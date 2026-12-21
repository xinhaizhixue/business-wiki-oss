// Only generated records, under a new temporary root. This benchmark isolates
// structural validation, publication and reads from model or network latency.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
const code = resolve(process.argv[2] || "runtime/dist/src");
const workspace = mkdtempSync(join(tmpdir(), "wiki-publication-"));
const moduleFor = (name) => import(pathToFileURL(join(code, name + ".js")));
process.env.HOME = workspace;
process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(workspace, "machine");
process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES = resolve(process.argv[3] || "src/brainwiki/resources");
process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY = "0";
const { initializeWorkspace } = await moduleFor("bootstrap"),
  { loadConfig } = await moduleFor("config");
const { Store } = await moduleFor("store"),
  { addText } = await moduleFor("ingest");
const { normalizePage, structuralReport, Publisher } = await moduleFor("publisher"),
  { buildBrief } = await moduleFor("intelligence");
const config = loadConfig(initializeWorkspace(workspace, { rootsMode: "none" }).brain_home);
const store = new Store(config, { readOnly: false });
store.initialize();
const n = Number(process.argv[4] ?? 700);
const tracks = {};
function measure(name, fn) {
  const start = performance.now();
  try {
    return fn();
  } finally {
    (tracks[name] ??= []).push(Math.round(performance.now() - start));
  }
}
try {
  const id = (await addText(config, store, "Release conditions and verified documentation.", "Reference", "reference"))
    .source_id;
  store.finishItems("sources", [id]);
  const refs = [{ source_id: id, locator: "fixture" }];
  const pages = new Map();
  for (let i = 0; i < n; i++) {
    const page = normalizePage({
      slug: "ref-" + i,
      title: "Entry " + i,
      summary: "Release conditions " + i,
      body: "Release conditions and verified documentation. ".repeat(12),
      page_type: "reference",
      aliases: [],
      tags: [],
      links: [],
      status: "verified",
      memory_scope: "project",
      validity_scope: "test",
      retention: "durable",
      retention_until: "",
      confidence: 0.8,
      claims: [{ text: "Documented condition " + i, status: "verified", confidence: 0.9, evidence: refs }],
      sources: refs,
    });
    pages.set(page.slug, page);
  }
  const connect = store.connect.bind(store);
  let connections = 0;
  store.connect = () => {
    connections++;
    return connect();
  };
  measure("seed", () =>
    store.recordGeneration("fixture-v1", store.getState("current_generation"), "fixture", "fixture", pages, {}),
  );
  const publisher = new Publisher(config, store);
  const byPhase = [];
  for (let j = 0; j < 3; j++) {
    connections = 0;
    const report = measure("structural", () => structuralReport(store, pages));
    assert.equal(report.errors.length, 0);
    const audits = connections;
    connections = 0;
    const { content_hash, created_at, updated_at, ...fields } = store.wikiPage("ref-" + j);
    const result = measure("publish", () =>
      publisher.publish(
        {
          decision: "publish",
          reason: "fixture",
          risk: "low",
          issues: [],
          pages: [
            { ...fields, summary: "amended release record " + j, body: fields.body + " amended release record " + j },
          ],
        },
        "fixture",
      ),
    );
    assert.equal(result.published, true);
    const writes = connections;
    assert.equal(store.pagesForGeneration(result.generation_id).size, n);
    assert.ok(
      readFileSync(join(config._brain_home, "wiki", "pages", "ref-" + j + ".md"), "utf8").includes(
        "amended release record " + j,
      ),
    );
    const answer = measure("query", () => buildBrief(store, "amended release record", { record: false, cwd: workspace }));
    assert.ok(answer.markdown.includes("amended release record"));
    assert.equal(answer.generation, result.generation_id);
    byPhase.push({ structural: audits, publish: writes });
  }
  console.log(JSON.stringify({ pages: n, ms: tracks, connections: byPhase }));
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
