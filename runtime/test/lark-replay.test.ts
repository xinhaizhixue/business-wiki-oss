import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { collectLark, setLarkEnabled } from "../src/lark.js";
import { Store } from "../src/store.js";

// The same native document can appear in consecutive discovery windows.
// Change the selector's wording independently of the evidence it sees.
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wiki-lark-replay-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brain = String(initializeWorkspace(root, { rootsMode: "none", agentProvider: "traex" }).brain_home);
  const native = join(root, "fixture-lark.cjs");
  const selector = join(root, "fixture-selector.cjs");
  const input = join(root, "input.json");
  const calls = join(root, "selection-count");
  const prelude = `#!${process.execPath}
const fs = require("node:fs");
const doc = JSON.parse(fs.readFileSync(${JSON.stringify(input)}, "utf8"));
`;
  writeFileSync(native, prelude + `
const action = process.argv.slice(2, 4).join(" ");
const data = action === "drive +search"
  ? {results:[{token:"fixture-id", title:doc.nativeTitle, owner_name:doc.owner, update_time_iso:"2026-01-01T00:00:00Z"}]}
  : action === "docs +fetch"
    ? {document:{document_id:"fixture-id", revision_id:doc.version, content:doc.body}} : null;
if (!data) process.exit(1);
console.log(JSON.stringify({ok:true,data}));`, { mode: 0o700 });
  writeFileSync(selector, prelude + `
fs.readFileSync(0);
fs.appendFileSync(${JSON.stringify(calls)}, "1");
const output = process.argv[process.argv.indexOf("--output-last-message") + 1];
const item = {candidate_id:"candidate-0001",title:doc.label,relevance_reason:"Reusable procedure",
  business_tags:["release"],memory_scope:"workspace",retention:"durable",retention_until:"",redact_terms:doc.terms};
fs.writeFileSync(output, JSON.stringify({selections:doc.skip ? [] : [item]}));`, { mode: 0o700 });
  const config = loadConfig(brain);
  await setLarkEnabled(config, true);
  config.lark_collector = { lark_cli_executable: native, settle_minutes: 0 };
  config.traex = { executable: selector, output_validation_retries: 0 };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const db = store.connect();
  t.after(() => db.close());
  const doc = {
    nativeTitle: "Deployment notes", version: "v1", owner: "Example Owner",
    body: "Rollback requires an audit.", label: "Release checklist", terms: [] as string[], skip: false,
  };
  async function run(change: Partial<typeof doc> = {}) {
    writeFileSync(input, JSON.stringify({ ...doc, ...change }));
    const result = await collectLark(config, new Store(config, { readOnly: false }), { streams: ["docs.opened"] });
    assert.equal(result.code, 0, JSON.stringify(result.result));
    return result.result.new_sources;
  }
  assert.equal(await run(), 1);
  const id = String(db.prepare("SELECT id FROM sources").get()!.id);
  const originals = join(brain, "raw", "sources", id, "origins");
  db.prepare("UPDATE sources SET status='done',processed_at=created_at,attempts=0").run();
  return { db, brain, originals, calls, run, doc };
}

test("overlapping Lark windows keep the first selected title without resetting completed work", async (t) => {
  const { db, run, calls, originals } = await fixture(t);
  const before = db.prepare("SELECT * FROM sources").get();
  const origin = db.prepare("SELECT * FROM source_origins").get();
  db.exec("UPDATE collector_items SET last_seen_at='2001-01-01T00:00:00Z'");
  assert.equal(await run({ label: "Rollback process" }), 0);
  assert.deepEqual(db.prepare("SELECT * FROM sources").get(), before);
  assert.deepEqual(db.prepare("SELECT * FROM source_origins").get(), origin);
  assert.equal(readdirSync(originals).length, 1);
  assert.equal(readFileSync(calls, "utf8"), "11");
  assert.notEqual(db.prepare("SELECT last_seen_at FROM collector_items").get()!.last_seen_at, "2001-01-01T00:00:00Z");
  assert.equal(await run({ skip: true }), 0);
  assert.equal(db.prepare("SELECT status FROM collector_items").get()!.status, "done");
});

test("a generated Lark title cannot undo a retry deadline or restart an active review", async (t) => {
  const { db, run } = await fixture(t);
  for (const state of ["queued", "processing", "quarantined"]) {
    db.prepare("UPDATE sources SET status=?,available_at='2099-01-01T00:00:00Z',attempts=2,error='retry',processed_at=NULL").run(state);
    const before = db.prepare("SELECT * FROM sources").get();
    assert.equal(await run({ label: "Another headline " + state }), 0);
    assert.deepEqual(db.prepare("SELECT * FROM sources").get(), before);
  }
});

test("native title, attribution, version and body changes still reach the Lark evidence queue", async (t) => {
  const { db, run, doc } = await fixture(t);
  assert.equal(await run({ nativeTitle: "Renamed", label: "New topic" }), 1);
  assert.equal(db.prepare("SELECT title FROM source_origins").get()!.title, "New topic");
  db.exec("UPDATE sources SET status='done'");
  assert.equal(await run({ nativeTitle: "Renamed", owner: "Different Owner", label: "New topic" }), 1);
  assert.match(String(db.prepare("SELECT metadata_json FROM source_origins").get()!.metadata_json), /Different Owner/);
  db.exec("UPDATE sources SET status='done'");
  assert.equal(await run({ version: "v2" }), 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM source_origins").get()!.n, 2);
  assert.equal(await run({ body: doc.body + " Another rule." }), 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sources").get()!.n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sources WHERE status='queued'").get()!.n, 2);
});

test("the current Lark redaction decision wins over an older generated title", async (t) => {
  const { db, run } = await fixture(t);
  assert.equal(await run({ label: "Checklist", terms: ["Release"] }), 1);
  assert.equal(db.prepare("SELECT title FROM source_origins").get()!.title, "Checklist");
  assert.equal(await run({ label: "Updated", terms: ["audit"] }), 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sources").get()!.n, 2);
});

test("a real Lark rename with an unchanged selector label requeues exactly once", async (t) => {
  const { db, run, doc } = await fixture(t);
  const nativeTitle = "Operations handbook";
  assert.equal(await run({ nativeTitle }), 1);
  const source = db.prepare("SELECT * FROM source_origins").get()!;
  assert.equal(source.title, doc.label);
  assert.match(JSON.parse(String(source.metadata_json)).lark_native_title_hash, /^[0-9a-f]{64}$/);
  db.exec("UPDATE sources SET status='done'");
  assert.equal(await run({ nativeTitle, label: "Another generated label" }), 0);
  assert.deepEqual(db.prepare("SELECT * FROM source_origins").get(), source);
  assert.equal(db.prepare("SELECT status FROM sources").get()!.status, "done");
});

test("a missing, damaged or differently scoped collector receipt cannot certify a replay", async (t) => {
  const { db, run } = await fixture(t);
  for (const [i, mutation] of [
    "UPDATE collector_items SET provider='lark:other'",
    "UPDATE collector_items SET payload_json='broken'",
    "UPDATE collector_items SET payload_json=json_set(payload_json,'$.content_hash','changed')",
    "UPDATE sources SET metadata_json=json_set(metadata_json,'$.collector_account','someone-else')",
    "UPDATE sources SET metadata_json=json_set(json_remove(metadata_json,'$.collector_account'),'$.sharing_consent_version',7)",
  ].entries()) {
    db.exec("UPDATE sources SET status='done'");
    db.exec("UPDATE collector_items SET payload_json=json_remove(payload_json,'$.selection_digest') WHERE provider='lark'");
    db.exec(mutation.startsWith("UPDATE collector_items") ? mutation + " WHERE provider='lark'" : mutation);
    assert.equal(await run({ label: "Fresh selection " + i }), 1);
    assert.equal(db.prepare("SELECT status FROM sources").get()!.status, "queued");
    assert.equal(db.prepare("SELECT title FROM source_origins").get()!.title, "Fresh selection " + i);
  }
});

test("a repeated Lark selection still checks immutable bytes before acknowledging the window", async (t) => {
  const { db, run, brain } = await fixture(t);
  const path = join(brain, String(db.prepare("SELECT stored_path FROM sources").get()!.stored_path));
  chmodSync(path, 0o600);
  writeFileSync(path, "changed outside the importer");
  const before = db.prepare("SELECT * FROM collector_items").get();
  await assert.rejects(run({ label: "A new headline" }), /"stage":"ingest"/);
  assert.deepEqual(db.prepare("SELECT * FROM collector_items").get(), before);
  assert.ok(db.prepare("SELECT active_window_start FROM collector_checkpoints").get()!.active_window_start);
});

test("legacy Lark receipts can retain a label and bind the next observation to its scope", async (t) => {
  const { db, run, doc } = await fixture(t);
  db.exec("UPDATE collector_items SET payload_json=json_remove(payload_json,'$.selection_digest')");
  assert.equal(await run({ label: "Fresh wording" }), 0);
  assert.equal(db.prepare("SELECT title FROM source_origins").get()!.title, doc.label);
  const row = db.prepare("SELECT payload_json FROM collector_items").get()!;
  assert.match(JSON.parse(String(row.payload_json)).selection_digest, /^[0-9a-f]{64}$/);
  db.exec("UPDATE collector_items SET payload_json=json_set(payload_json,'$.selection_digest','not-this-account')");
  assert.equal(await run({ label: "  Reassessed  " }), 1);
  assert.equal(db.prepare("SELECT title FROM source_origins").get()!.title, "Reassessed");
  assert.equal(await run({ label: "Another name" }), 0);
  db.exec("UPDATE source_origins SET title='Title from another import'");
  assert.equal(await run({ label: "Current selection" }), 1);
  assert.equal(db.prepare("SELECT title FROM source_origins").get()!.title, "Current selection");
});
