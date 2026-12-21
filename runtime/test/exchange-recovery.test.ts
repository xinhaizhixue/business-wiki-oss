import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { WikiProposal } from "../src/contracts.js";
import { Store } from "../src/store.js";
import { addText, addUploadedBytes, ingestExternalText } from "../src/ingest.js";
import { Publisher } from "../src/publisher.js";
import { validateProposal } from "../src/validation.js";
import { applyPackage, buildPackage, previewPackage, readPackage } from "../src/exchange.js";
import { deliveryByStream } from "../src/lark-progress.js";
import { search } from "../src/retrieval.js";
import { storageFootprint } from "../src/storage-footprint.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wiki-restore-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function library(name: string) {
  const dir = join(root, name);
  mkdirSync(dir);
  const config = loadConfig(
    String(initializeWorkspace(dir, { name, rootsMode: "none", agentProvider: "traex" }).brain_home),
  );
  const store = new Store(config, { readOnly: false });
  store.initialize();
  return store;
}

const evidence = "CanaryRestore protocol v2 requires staging verification before deployment.";
function publish(store: Store, id: string, body = evidence) {
  const refs = [{ source_id: id, locator: "chars:0-" + body.length }];
  const proposal: WikiProposal = {
    decision: "publish",
    reason: "test recovery",
    risk: "low",
    issues: [],
    pages: [
      {
        slug: "canary-restore",
        title: "CanaryRestore",
        summary: body,
        body,
        aliases: [],
        tags: [],
        links: [],
        status: "verified",
        confidence: 0.9,
        page_type: "reference",
        validity_scope: "staging",
        memory_scope: "workspace",
        retention: "durable",
        retention_until: "",
        claims: [{ text: body, status: "verified", confidence: 0.9, evidence: refs }],
        sources: refs,
      },
    ],
  };
  validateProposal(store.config, store, proposal);
  new Publisher(store.config, store).publish(proposal, "rehearsal");
}

test("exchange restore starts with immutable raw evidence, compiles locally and survives a second import", async () => {
  const from = library("a"),
    to = library("b");
  const src = await addText(from.config, from, evidence, "Restore receipt");
  from.finishItems("sources", [src.id]);
  publish(from, src.id);
  from.importSpooledEvent({
    id: "evt-check",
    event_type: "Stop",
    payload: { text: "rehearsal" },
    session_id: "local-session",
    cwd: "",
    created_at: new Date().toISOString(),
    priority: 4,
  });
  const archive = await readPackage(await buildPackage(from.config, from));
  const plan = previewPackage(to, archive);
  assert.equal(plan.target.name, "b");
  assert.equal(plan.plan.will_queue, 2);
  assert.equal(plan.safe_to_apply, true);
  assert.equal(to.stats().sources, 0);
  await assert.rejects(
    applyPackage(to.config, to, archive, archive.sha256, previewPackage(from, archive).preview_id),
    /重新预览/,
  );
  assert.equal(to.stats().sources, 0);
  const receipt = await applyPackage(to.config, to, archive, archive.sha256, plan.preview_id);
  assert.equal(receipt.inserted_sources, 1);
  assert.equal(to.stats().pages, 0, "snapshot alone cannot publish knowledge");
  assert.equal(to.evidenceRecords([src.id])[0]?.text, evidence);
  assert.ok(search(to, "CanaryRestore").sources.some((r) => r.source_id === src.id));
  to.finishItems("sources", [src.id]);
  publish(to, src.id);
  const reopened = new Store(to.config);
  assert.equal(search(reopened, "CanaryRestore").pages[0]?.slug, "canary-restore");
  const claim = reopened.wikiPage("canary-restore")!.claims[0]!;
  assert.equal(claim.text, evidence);
  assert.equal(reopened.evidenceRecords([claim.evidence[0]!.source_id])[0]?.text, evidence);
  await assert.rejects(applyPackage(to.config, to, archive, archive.sha256, plan.preview_id), /重新预览/);
  const again = previewPackage(to, archive);
  assert.equal(again.plan.will_queue, 0);
  assert.equal((await applyPackage(to.config, to, archive, archive.sha256, again.preview_id)).changes, 0);
  assert.equal(to.stats().sources, 1);
  assert.equal(to.stats().events, 1);
  assert.equal((await applyPackage(from.config, from, archive, archive.sha256)).changes, 0);
});

test("exchange preflights the full package, origin revisions and page conflicts before any import", async () => {
  const origin = "https://example.test/process";
  const from = library("from"),
    to = library("to");
  const older = await ingestExternalText(to.config, to, "Apply the legacy policy.", {
    title: "Runbook",
    kind: "document",
    originalUri: origin,
  });
  const newer = await ingestExternalText(from.config, from, evidence, {
    title: "Runbook",
    kind: "document",
    originalUri: origin,
  });
  to.finishItems("sources", [older.id]);
  from.finishItems("sources", [newer.id]);
  publish(to, older.id, "Apply the legacy policy.");
  publish(from, newer.id);
  const archive = await readPackage(await buildPackage(from.config, from));
  const plan = previewPackage(to, archive);
  assert.equal(plan.plan.page_snapshot_conflicts, 1);
  assert.equal(plan.plan.potential_source_versions, 1);
  assert.equal(plan.potential_conflicts.length, 2);
  const previous = to.getState("current_generation");
  await applyPackage(to.config, to, archive, archive.sha256, plan.preview_id);
  assert.equal(to.getState("current_generation"), previous);
  assert.equal(to.wikiPage("canary-restore")!.claims[0]!.text, "Apply the legacy policy.");
  assert.equal(to.evidenceRecords([older.id, newer.id]).length, 2);
  const event = {
    id: "evt-shared",
    event_type: "Stop",
    cwd: "",
    payload: { text: "v1" },
    priority: 5,
    created_at: new Date().toISOString(),
  };
  to.importSpooledEvent(event);
  from.importSpooledEvent({ ...event, payload: { text: "v2" } });
  const extra = await addText(from.config, from, "Extra new material", "New");
  const conflict = await readPackage(await buildPackage(from.config, from));
  assert.equal(previewPackage(to, conflict).safe_to_apply, false);
  await assert.rejects(applyPackage(to.config, to, conflict), /immutable ID/);
  assert.equal(to.evidenceRecords([extra.id]).length, 0);
  assert.equal(existsSync(join(to.config._brain_home, "raw", "sources", extra.id)), false);
});

test("duplicate bytes with new names retain one file, storage reports separate buckets and preserves history", async () => {
  const store = library("store"),
    config = store.config;
  const src = await addUploadedBytes(config, store, Buffer.from(evidence), "first.md");
  const other = await addUploadedBytes(config, store, Buffer.from(evidence), "same.md");
  assert.equal(src.stored_path, other.stored_path);
  assert.equal(other.inserted, false);
  assert.equal(
    readdirSync(join(config._brain_home, "raw", "sources", src.id)).filter((f) => f.endsWith(".md")).length,
    1,
  );
  store.finishItems("sources", [src.id]);
  publish(store, src.id);
  writeFileSync(join(config._brain_home, "staging", "sample"), "staging");
  const stats = await storageFootprint(store);
  assert.ok(stats.complete);
  for (const key of ["raw", "database", "generations", "temporary"] as const)
    assert.ok(Number(stats.allocated_bytes[key]) > 0, key);
  assert.ok(existsSync(join(config._brain_home, "staging", "sample")));
  assert.equal(store.currentWikiPages().size, 1);
});

test("collection, complete review, published evidence and raw FTS receipts remain independent", async () => {
  const store = library("stages");
  const source = await addText(store.config, store, evidence, "Restore receipt");
  const db = store.connect();
  try {
    const log =
      db.prepare(`INSERT INTO collector_items(provider,stream,external_id,external_version,original_uri,title,payload_json,status,available_at,first_seen_at,last_seen_at,processed_at,source_id)
        VALUES(?, 'docs.opened', ?, 'v1','opaque','fixture','{}','done','now','now','now','now',?)`);
    log.run("lark", "a", source.id);
    log.run("lark", "b", source.id);
    log.run("lark:other", "c", "unrelated");
    const stages = () => deliveryByStream(db, "lark").get("docs.opened")!;
    assert.equal(stages().collected, 1);
    assert.equal(stages().compiled, 0);
    assert.equal(stages().raw_indexed, 1);
    assert.equal(stages().published, 0);
    store.finishItems("sources", [source.id]);
    assert.equal(stages().compiled, 0);
    db.prepare("INSERT INTO source_compilation VALUES(?,?,?,0,?,1,'now')").run(
      source.id,
      evidence.length,
      "review",
      "input",
    );
    assert.equal(stages().compiled, 1);
    assert.equal(stages().page_indexed, 0);
    publish(store, source.id);
    assert.equal(stages().page_indexed, 1);
    assert.equal(stages().published, 1);
    db.exec("UPDATE pages SET sources_json='[]'");
    assert.equal(stages().published, null);
    const scoped = () => search(store, "CanaryRestore", { filters: { environment: "staging" } }).sources;
    assert.ok(
      scoped().some((row) => row.source_id === source.id),
      "claim evidence with no top-level reference is retained",
    );
    store.initialize();
    assert.ok(scoped().some((row) => row.source_id === source.id));
    assert.equal(stages().published, 1);
    db.exec("DELETE FROM pages_fts");
    assert.equal(stages().published, 1);
    assert.equal(stages().page_indexed, 0);
  } finally {
    db.close();
  }
});
