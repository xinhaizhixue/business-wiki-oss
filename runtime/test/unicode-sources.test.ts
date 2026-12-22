import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test, { afterEach, beforeEach } from "node:test";
import JSZip from "jszip";
import { PNG } from "pngjs";
import { PDFDocument, StandardFonts } from "pdf-lib";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { buildPackage, readPackage } from "../src/exchange.js";
import { addPath, storeBytes } from "../src/ingest.js";
import { prepareSourceWindow } from "../src/source-coverage.js";
import { Store } from "../src/store.js";
import { sha256 } from "../src/util.js";

let root: string, store: Store;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "unicode-evidence-"));
  const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
  store = new Store(config, { readOnly: false });
  store.initialize();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function office(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Check the first leaf.</w:t></w:r></w:p></w:body></w:document>');
  zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  return zip.generateAsync({ type: "nodebuffer" });
}

test("non-Latin filenames retain usable content types, evidence and attachments", async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText("Morning journal", { x: 25, y: 65, font });
  const formats = [
    ["观察记录.md", Buffer.from("First bloom"), "text/markdown", "First bloom"],
    ["🌱.docx", await office(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "first leaf"],
    ["記録.PDF", Buffer.from(await pdf.save()), "application/pdf", "Morning journal"],
    ["🌿.png", PNG.sync.write(new PNG({ width: 48, height: 48 })), "image/png", ""],
  ] as const;
  for (const [name, data, type, expected] of formats) {
    const file = join(root, name);
    writeFileSync(file, data);
    const [added] = await addPath(store.config, store, file);
    assert.ok(added?.inserted);
    const [item] = store.evidenceRecords([added.source_id]);
    assert.ok(item);
    assert.equal(item.media_type, type);
    assert.equal(item.metadata.extraction_error, undefined);
    assert.ok(item.text.includes(expected));
    if (type === "image/png" || type === "application/pdf") assert.ok(added.visual_assets > 0);
    assert.deepEqual(readFileSync(join(store.config._brain_home, item.stored_path)), data);
    assert.equal(added.content_hash, sha256(data));
    assert.equal(added.source_id, "src-" + sha256(data).slice(0, 24));
  }
  const exported = await readPackage(await buildPackage(store.config, store));
  assert.equal(exported.sources.length, formats.length);
});

async function suffixOnly(suffix: string, data: Buffer) {
  const row = await storeBytes(store.config, store, data, { filename: "sample" + suffix, originalUri: "test://greenhouse/input" });
  const raw = join(store.config._brain_home, row.stored_path);
  const stored = join(dirname(row.stored_path), suffix);
  renameSync(raw, join(store.config._brain_home, stored));
  const db = store.connect();
  try {
    db.prepare("UPDATE sources SET stored_path=?,media_type='application/octet-stream',metadata_json=?,extracted_text='' WHERE id=?")
      .run(stored, JSON.stringify({ suffix, extraction_error: "Unsupported type", needs_visual_inspection: true }), row.id);
  } finally { db.close(); }
  const [item] = store.evidenceRecords([row.id]);
  assert.ok(item);
  return item;
}

test("coverage recovers verified extension-only sources without moving their original bytes", async () => {
  for (const [suffix, data, compare] of [
    [".docx", await office(), "first leaf"], [".MD", Buffer.from("First bloom"), "First bloom"],
  ] as const) {
    const record = await suffixOnly(suffix, data);
    const before = join(store.config._brain_home, record.stored_path);
    const window = await prepareSourceWindow(store, record);
    assert.equal(window.record.id, record.id);
    assert.equal(window.record.stored_path, record.stored_path);
    assert.equal(window.record.metadata.extraction_error, null);
    assert.ok(window.record.text.includes(compare));
    assert.equal(sha256(readFileSync(before)), record.content_hash);
    assert.equal(existsSync(join(dirname(before), "source" + suffix)), false);
    const [saved] = store.evidenceRecords([record.id]);
    assert.ok(saved?.text.includes(compare));
  }
});

test("export assigns a supported member name to an extension-only source without rewriting the source", async () => {
  const record = await suffixOnly(".docx", await office());
  const exported = await readPackage(await buildPackage(store.config, store));
  const [member] = exported.sources;
  assert.ok(member);
  assert.match(String(member.filename), /^.+\.docx$/);
  assert.equal(member.content_hash, record.content_hash);
  assert.equal(basename(store.evidenceRecords([record.id])[0]!.stored_path), ".docx");
});

test("unknown hidden files remain unsupported and recovery checks the original content hash", async () => {
  const bytes = Buffer.from("First bloom");
  await assert.rejects(storeBytes(store.config, store, bytes, { filename: ".md", originalUri: "test://hidden" }), /unsupported source type/);
  await assert.rejects(storeBytes(store.config, store, bytes, { filename: "苗圃.unsupported", originalUri: "test://input" }), /unsupported source type/);
  const record = await suffixOnly(".md", bytes);
  const raw = join(store.config._brain_home, record.stored_path);
  rmSync(raw);
  writeFileSync(raw, "Unexpected replacement");
  await assert.rejects(prepareSourceWindow(store, record), /integrity|checksum|hash/);
});

test("an existing curated extraction is never replaced by a filename fallback", async () => {
  const item = await suffixOnly(".docx", await office());
  const text = "Curated note attached to this source";
  const db = store.connect();
  try {
    db.prepare("UPDATE sources SET extracted_text=? WHERE id=?").run(text, item.id);
  } finally { db.close(); }
  const record = store.evidenceRecords([item.id])[0]!;
  assert.equal((await prepareSourceWindow(store, record)).record.text, text);
  assert.equal(store.evidenceRecords([item.id])[0]!.text, text);
});

test("a recovered image keeps its verified type and remains eligible for preview", async () => {
  const bytes = PNG.sync.write(new PNG({ width: 48, height: 48 }));
  const record = await suffixOnly(".png", bytes);
  const window = await prepareSourceWindow(store, record);
  assert.equal(window.record.media_type, "image/png");
  assert.equal(window.record.metadata.needs_visual_inspection, true);
  assert.ok(Array.isArray(window.record.metadata.visual_assets) && window.record.metadata.visual_assets.length > 0);
  assert.equal(store.evidenceRecords([record.id])[0]?.media_type, "image/png");
  assert.deepEqual(readFileSync(join(store.config._brain_home, record.stored_path)), bytes);
});

test("a recovered PDF is identified for preview and its original bytes are immutable", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Bridge journal", { x: 35, y: 55, font: await pdf.embedFont(StandardFonts.Helvetica) });
  const bytes = Buffer.from(await pdf.save());
  const record = await suffixOnly(".pdf", bytes);
  const window = await prepareSourceWindow(store, record);
  assert.equal(window.record.media_type, "application/pdf");
  assert.equal(store.evidenceRecords([record.id])[0]?.media_type, "application/pdf");
  assert.ok(window.record.text.includes("Bridge journal"));
  assert.deepEqual(readFileSync(join(store.config._brain_home, record.stored_path)), bytes);
});

test("recovery drops stale visual error hints for text and respects explicit media types", async () => {
  const record = await suffixOnly(".md", Buffer.from("A short garden note."));
  const window = await prepareSourceWindow(store, record);
  assert.equal(window.record.metadata.needs_visual_inspection, undefined);
  assert.equal(window.record.media_type, "text/markdown");
  const second = await suffixOnly(".txt", Buffer.from("The second garden note."));
  const db = store.connect();
  try {
    db.prepare("UPDATE sources SET media_type=? WHERE id=?").run("text/x-garden-notes", second.id);
  } finally { db.close(); }
  await prepareSourceWindow(store, store.evidenceRecords([second.id])[0]!);
  assert.equal(store.evidenceRecords([second.id])[0]?.media_type, "text/x-garden-notes");
});
