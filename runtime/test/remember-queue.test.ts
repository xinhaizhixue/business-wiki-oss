import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { afterEach, beforeEach } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { importEventSpool, queueRemember } from "../src/spool.js";

let root: string, brain: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "wiki-remember-queue-")); brain = String(initializeWorkspace(root, { rootsMode: "none" }).brain_home); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function ingest() {
  const config = loadConfig(brain); const store = new Store(config, { readOnly: false }); store.initialize();
  return { store, result: importEventSpool(config, store) };
}

test("queued explicit memory leaves the database unchanged until the worker imports it", () => {
  const before = readFileSync(join(brain, "state", "wiki.db"));
  const config = loadConfig(brain);
  const receipt = queueRemember(config, "A durable procedure: validate identities before writing.", "Procedure");
  assert.equal(receipt.queued_for_ingestion, true); assert.equal(receipt.final_insertion_pending, true);
  assert.equal("inserted" in receipt, false); assert.equal("provenance_updated" in receipt, false);
  assert.deepEqual(readFileSync(join(brain, "state", "wiki.db")), before);
  const { result } = ingest();
  assert.equal(result.removed, 1); assert.equal(result.inserted, 1);
  const saved = (result.remembered as Array<Record<string, unknown>>)[0];
  assert.ok(saved);
  assert.equal(saved.source_id, receipt.source_id); assert.equal(saved.inserted, true); assert.equal(saved.provenance_updated, true);
  queueRemember(config, "A durable procedure: validate identities before writing.", "Procedure");
  const repeated = ingest().result;
  assert.equal(repeated.inserted, 0); assert.equal(repeated.replayed, 1);
});

test("queue redacts credentials before disk persistence and rejects tampered or path-bearing payloads", () => {
  const config = loadConfig(brain);
  const receipt = queueRemember(config, "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345", "Redaction");
  const file = join(brain, "state", "event-spool", `${receipt.queue_event_id}.json`);
  const text = readFileSync(file, "utf8"); assert.ok(!text.includes("abcdefghijklmnopqrstuvwxyz012345"));
  const event = JSON.parse(text); event.payload.path = "/private/credential";
  writeFileSync(file, JSON.stringify(event), { mode: 0o600 });
  const result = ingest().result; assert.equal(result.inserted, 0); assert.equal((result.errors as unknown[]).length, 1); assert.equal(existsSync(file), true);
});

test("unsafe spool links and permissions cannot become source evidence", () => {
  const config = loadConfig(brain); const receipt = queueRemember(config, "Safe text", "Safety");
  const file = join(brain, "state", "event-spool", `${receipt.queue_event_id}.json`);
  chmodSync(file, 0o644); assert.equal((ingest().result.errors as unknown[]).length, 1);
  chmodSync(file, 0o600); const body = readFileSync(file); rmSync(file);
  const outside = join(root, "outside.json"); writeFileSync(outside, body, { mode: 0o600 }); symlinkSync(outside, file);
  assert.equal((ingest().result.errors as unknown[]).length, 1);
  assert.throws(() => queueRemember(config, "Safe text", "Safety"));
});

test("explicit queue works with capture disabled and rejects empty or oversized content", () => {
  const config = loadConfig(brain); config.capture = { enabled_events: [] };
  assert.throws(() => queueRemember(config, "  ", "Empty"));
  assert.throws(() => queueRemember(config, "x".repeat(2_000_001), "Large"));
  const receipt = queueRemember(config, "Explicit note independent of conversation capture.", "Explicit");
  const store = new Store(config, { readOnly: false }); store.initialize();
  assert.equal(importEventSpool(config, store).inserted, 1); assert.ok(receipt.source_id);
});

test("CLI queue mode bypasses writable Store initialization and preserves direct remember behavior", () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  for (const queued of [true, false]) {
    const child = spawnSync(process.execPath, [cli, "--brain-home", brain, "remember", "--stdin", "--title", queued ? "Queued" : "Direct"], {
      input: queued ? "Queued CLI note" : "Direct CLI note", encoding: "utf8", cwd: root,
      env: { ...process.env, BUSINESS_WIKI_OSS_REMEMBER_MODE: queued ? "queue" : "" },
    });
    assert.equal(child.status, 0, child.stderr);
    const receipt = JSON.parse(child.stdout);
    assert.equal(receipt.queued_for_ingestion, queued ? true : undefined);
    assert.equal(receipt.inserted, queued ? undefined : true);
  }
  assert.equal(readdirSync(join(brain, "state", "event-spool")).filter(name => name.endsWith(".json")).length, 1);
  assert.equal(ingest().result.inserted, 1);
});
