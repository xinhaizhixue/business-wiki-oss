import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { WikiPage } from "../src/contracts.js";
import { physicalStoragePlan } from "../src/physical-storage.js";
import { Publisher } from "../src/publisher.js";
import { remember } from "../src/sources.js";
import { Store } from "../src/store.js";

const bundle = fileURLToPath(new URL("../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs", import.meta.url));

function page(slug: string, identifiers: string[]): WikiPage {
  const sources = identifiers.map(source_id => ({ source_id, locator: "maintenance note" }));
  const text = `Check the ${slug} bench`;
  return {
    slug, title: text, page_type: "reference", summary: text, body: text, status: "verified",
    aliases: [], tags: [], links: [], confidence: 0.9, memory_scope: "workspace",
    retention: "durable", retention_until: "", validity_scope: "Greenhouse benches",
    sources, claims: [{ text, status: "verified", confidence: 0.9, evidence: sources }],
  };
}

test("storage previews the post-transition archive without mutating tiers, including shared evidence and newly hot pages", t => {
  const workspace = mkdtempSync(join(tmpdir(), "wiki-tier-preview-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const home = String(initializeWorkspace(workspace, { rootsMode: "none" }).brain_home);
  const config = loadConfig(home);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const seed = (name: string) =>
    String(remember(config, store, `Inspect the ${name} bench before watering.\n`.repeat(200), name).source_id);
  const cooling = seed("north");
  const warming = seed("south");
  const shared = seed("shared");
  store.finishItems("sources", [cooling, warming, shared]);
  new Publisher(config, store).publish({
    decision: "publish", risk: "low", reason: "tier transitions", issues: [],
    pages: [page("north", [cooling, shared]), page("south", [warming, shared])],
  }, "tier transitions");
  const database = store.connect();
  try {
    const insert = database.prepare(`INSERT INTO page_tiers(page_slug,tier,last_accessed_at,updated_at)
      VALUES(?,?,?,?) ON CONFLICT(page_slug) DO UPDATE SET
      tier=excluded.tier,last_accessed_at=excluded.last_accessed_at`);
    const now = new Date().toISOString();
    insert.run("north", "hot", "2020-01-01T00:00:00.000Z", now);
    insert.run("south", "cold", now, now);
  } finally { database.close(); }

  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ["--no-warnings", bundle, "--brain-home", home, "storage", ...args], {
      env: { HOME: workspace, PATH: process.env.PATH, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" },
      cwd: workspace, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const prior = physicalStoragePlan(config, store);
  assert.deepEqual(prior.candidates.map(item => item.subject_id), [warming]);
  const directory = (id: string) => join(home, "raw", "sources", id);
  const paths = [cooling, warming, shared].map(directory);
  const before = readFileSync(join(home, "config.json"));
  assert.equal(run().physical_archive.enabled, false);
  const preview = run("--archive");
  assert.equal(preview.physical_archive.enabled, true);
  assert.equal(preview.tiers.changes.length, 2);
  assert.equal(preview.physical_archive.candidates.length, 1);
  assert.equal(preview.physical_archive.candidates[0].subject_id, cooling);
  assert.ok(paths.every(path => existsSync(path)));
  assert.deepEqual(physicalStoragePlan(config, store), prior);

  const applied = run("--archive", "--apply");
  assert.deepEqual(applied.plan.physical_archive, preview.physical_archive);
  assert.deepEqual(applied.result.physical_archive.errors, []);
  assert.equal(applied.result.physical_archive.archived, 1);
  assert.equal(applied.result.physical_archive.results[0].subject_id, cooling);
  assert.ok(!existsSync(directory(cooling)));
  assert.ok(existsSync(directory(warming)));
  assert.ok(existsSync(directory(shared)));
  assert.deepEqual(run("--archive").physical_archive.candidates, []);
  assert.equal(run("--rehydrate-source", cooling).rehydrated, true);
  assert.ok(paths.every(path => existsSync(path)));
  assert.deepEqual(readFileSync(join(home, "config.json")), before);
});
