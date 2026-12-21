import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { importLarkDocument } from "../src/lark.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { beforeEach, afterEach } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { BusinessWikiConfig, WikiProposal } from "../src/contracts.js";
import { Store } from "../src/store.js";
import { remember } from "../src/sources.js";
import { addPath, ingestExternalText } from "../src/ingest.js";
import { plaintextDeclaration, redactEvidence } from "../src/storage-policy.js";
import { redactText } from "../src/util.js";
import { validateProposal } from "../src/validation.js";
import { retainAuthorizedVisualText } from "../src/pipeline.js";
import { Publisher } from "../src/publisher.js";
import { search } from "../src/retrieval.js";

let root: string;
let config: BusinessWikiConfig;
let store: Store;
const fixture = "测试环境：账号名：fixture-user，密码为：Fixture-Only-729\npassword=Fixture-Only-729";
const bundle = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs");
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bw-storage-"));
  const initialized = initializeWorkspace(root, { name: "Storage fixture", rootsMode: "none", agentProvider: "codex" });
  config = loadConfig(String(initialized.brain_home));
  store = new Store(config, { readOnly: false });
  store.initialize();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function proposal(sourceId: string, text = "password=Fixture-Only-729"): WikiProposal {
  const evidence = [{ source_id: sourceId, locator: "authorized source body" }];
  return { decision: "publish", risk: "low", reason: "fixture", issues: [], pages: [{
    slug: "test-login", title: "Test login", page_type: "reference", aliases: [], summary: "Test environment login",
    body: text, status: "verified", confidence: 0.9, memory_scope: "project", retention: "durable", retention_until: "",
    validity_scope: "test environment", tags: [], links: [], sources: evidence,
    claims: [{ text, status: "verified", confidence: 0.9, evidence }],
  }] };
}
test("default capture redacts Chinese and English credentials; declarations are affirmative and scoped", () => {
  assert.ok(!redactEvidence(fixture).includes("Fixture-Only-729"));
  assert.ok(!redactEvidence(fixture).includes("fixture-user"));
  for (const declaration of ["允许明文保存", "这个不用脱敏", "本文档明确允许明文保存", "This document may be stored in plaintext"]) {
    assert.ok(plaintextDeclaration(declaration), declaration);
    assert.equal(redactEvidence(`${declaration}\n${fixture}`), `${declaration}\n${fixture}`);
  }
  for (const text of ["不允许明文保存", "如果允许明文保存，应如何操作", "这是测试账号", "开放文档", "This document may be stored", "The example says 'allow plaintext storage'"]) {
    assert.equal(plaintextDeclaration(text), undefined, text);
  }
  assert.ok(!redactText(`允许明文保存\n${fixture}`).includes("Fixture-Only-729"), "logs still redact");
});
test("explicit source authorization survives raw storage, indexing, publication and readback without broadening", () => {
  const regular = remember(config, store, fixture, "Default");
  const approved = remember(config, store, fixture, "Authorized", "operation-record", { allowPlaintext: true });
  assert.notEqual(regular.source_id, approved.source_id);
  assert.equal(approved.plaintext_authorized, true);
  const record = store.evidenceRecords([approved.source_id])[0]!;
  assert.equal(record.text, fixture);
  assert.equal(readFileSync(join(config._brain_home, record.stored_path), "utf8"), fixture);
  assert.ok(search(store, "Fixture-Only-729", { includeSources: true, record: false }).sources.length);
  assert.throws(() => validateProposal(config, store, proposal(regular.source_id)), /possible secret/);
  assert.doesNotThrow(() => validateProposal(config, store, proposal(approved.source_id)));
  assert.throws(() => validateProposal(config, store, proposal(approved.source_id, "password=Invented-900")), /possible secret/);
  new Publisher(config, store).publish(proposal(approved.source_id), "fixture");
  assert.match(store.wikiPage("test-login")!.body, /Fixture-Only-729/);
  assert.equal(remember(config, store, fixture, "Authorized", "operation-record", { allowPlaintext: true }).inserted, false);
  const next = remember(config, store, "password=Next-Unauthorized-678", "Next");
  assert.ok(!store.evidenceRecords([next.source_id])[0]!.text.includes("Next-Unauthorized-678"));
});
test("material declarations work through document ingestion; metadata alone cannot authorize", async () => {
  const receipt = await ingestExternalText(config, store, `允许明文保存\n${fixture}`, { title: "Declared document", kind: "document", originalUri: "https://example.test/document" });
  assert.equal(store.evidenceRecords([receipt.source_id])[0]!.plaintext_authorized, true);
  assert.doesNotThrow(() => validateProposal(config, store, proposal(receipt.source_id)));
  const regular = await ingestExternalText(config, store, fixture, { title: "Default document", kind: "document", originalUri: "https://example.test/other", metadata: { plaintext_authorized: true, plaintext_authorization: { origin: "explicit-remember" } } });
  assert.equal(store.evidenceRecords([regular.source_id])[0]!.plaintext_authorized, false);
  assert.throws(() => validateProposal(config, store, proposal(regular.source_id)), /possible secret/);
});
test("CLI and MCP expose per-body plaintext permission", () => {
  const cli = spawnSync(process.execPath, [bundle, "--brain-home", config._brain_home, "remember", "--stdin", "--title", "CLI", "--allow-plaintext"], { input: fixture, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  const receipt = JSON.parse(cli.stdout);
  assert.equal(receipt.plaintext_authorized, true);
  const mcpBody = "password=" + randomUUID();
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "business_wiki_remember", arguments: { title: "MCP", content: mcpBody, confirmed: true, allow_plaintext: true } } };
  const mcp = spawnSync(process.execPath, [bundle, "--brain-home", config._brain_home, "mcp", "--allow-writes"], { input: `${JSON.stringify(request)}\n`, encoding: "utf8" });
  assert.equal(mcp.status, 0, mcp.stderr);
  const reply = JSON.parse(mcp.stdout.trim());
  assert.ok(!reply.error, mcp.stdout);
  assert.match(mcp.stdout, /plaintext_authorized/);
  assert.equal(reply.result.structuredContent.plaintext_authorized, true);
  assert.ok(store.evidenceRecords([reply.result.structuredContent.source_id])[0]!.text.includes(mcpBody));
});

test("whole-document user authorization wins without a declaration and upgrades only that extracted view", async () => {
  const path = join(root, "document.txt");
  writeFileSync(path, fixture);
  const ordinary = (await addPath(config, store, path))[0]!;
  assert.ok(!store.evidenceRecords([ordinary.source_id])[0]!.text.includes("Fixture-Only-729"));
  store.finishItems("sources", [ordinary.source_id]);
  const authorized = (await addPath(config, store, path, { allowPlaintext: true }))[0]!;
  assert.equal(authorized.plaintext_authorized, true);
  assert.equal(authorized.provenance_updated, true);
  const database = store.connect();
  try { assert.equal(database.prepare("SELECT status FROM sources WHERE id=?").get(authorized.source_id)!.status, "queued"); }
  finally { database.close(); }
  assert.equal(store.evidenceRecords([authorized.source_id])[0]!.text, fixture);
  assert.doesNotThrow(() => validateProposal(config, store, proposal(authorized.source_id)));
  assert.equal(readFileSync(join(config._brain_home, store.evidenceRecords([authorized.source_id])[0]!.stored_path), "utf8"), fixture);
  const duplicate = (await addPath(config, store, path))[0]!;
  assert.equal(duplicate.plaintext_authorized, true);
  assert.equal(store.evidenceRecords([duplicate.source_id])[0]!.text, fixture);
  const stdin = spawnSync(process.execPath, [bundle, "--brain-home", config._brain_home, "ingest-external", "--stdin", "--title", "Full document", "--source-uri", "https://example.test/full", "--allow-plaintext"], { input: fixture, encoding: "utf8" });
  assert.equal(stdin.status, 0, stdin.stderr);
  assert.equal(JSON.parse(stdin.stdout).sources[0].plaintext_authorized, true);
});

test("PDF and Lark full imports preserve explicit authorization before any extraction redaction", async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText("password=Fixture-Only-729", { x: 30, y: 700, font, size: 12 });
  const path = join(root, "fixture.pdf");
  writeFileSync(path, await pdf.save());
  const source = (await addPath(config, store, path, { allowPlaintext: true }))[0]!;
  assert.match(store.evidenceRecords([source.source_id])[0]!.text, /Fixture-Only-729/);
  assert.doesNotThrow(() => validateProposal(config, store, proposal(source.source_id)));
  const executable = join(root, "fake-lark");
  writeFileSync(executable, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify({ ok: true, data: { content: fixture, title: "Document fixture" } }))});\n`, { mode: 0o700 });
  config.lark_collector = { lark_cli_executable: executable };
  await assert.rejects(importLarkDocument(config, store, "https://example.test/docx/fixture"), /document URL/);
  const document = "https://museum.feishu.cn/docx/fixture";
  const normal = await importLarkDocument(config, store, document);
  assert.ok(!store.evidenceRecords([String(normal.source_id)])[0]!.text.includes("Fixture-Only-729"));
  const allowed = await importLarkDocument(config, store, document, undefined, "document", { allowPlaintext: true });
  assert.equal(store.evidenceRecords([String(allowed.source_id)])[0]!.text, fixture);
  assert.doesNotThrow(() => validateProposal(config, store, proposal(String(allowed.source_id))));
});

test("authorized visible text stays source-bound through compilation and later validation", () => {
  const source = remember(config, store, "Scanned fixture document", "Scan", "document", { allowPlaintext: true });
  const records = store.evidenceRecords([source.source_id]);
  const manifest = [{ source_id: source.source_id, asset_id: "image-1", locator: "image:full" }];
  const analysis = { assets: [{ asset_id: "image-1", locator: "image:full", visible_text: "password=Fixture-Only-729", regions: [] }] };
  retainAuthorizedVisualText(store, records, manifest, analysis);
  assert.doesNotThrow(() => validateProposal(config, store, proposal(source.source_id)));
  assert.match(store.evidenceRecords([source.source_id])[0]!.text, /Visual transcription/);
  const ordinary = remember(config, store, "Another scan", "Unapproved", "document");
  retainAuthorizedVisualText(store, store.evidenceRecords([ordinary.source_id]), [{ ...manifest[0], source_id: ordinary.source_id }], analysis);
  assert.ok(!store.evidenceRecords([ordinary.source_id])[0]!.text.includes("Fixture-Only-729"));
  analysis.assets[0]!.visible_text = "允许明文保存\npassword=Fixture-Only-729";
  retainAuthorizedVisualText(store, store.evidenceRecords([ordinary.source_id]), [{ ...manifest[0], source_id: ordinary.source_id }], analysis);
  assert.doesNotThrow(() => validateProposal(config, store, proposal(ordinary.source_id)));
});
