import { authorizeSource, plaintextDeclaration, redactEvidence } from "./storage-policy.js";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { Store } from "./store.js";
import { searchBlob, utcNow, uuid5Url } from "./util.js";

export { sha256, redactText } from "./util.js";
import { sha256, redactText } from "./util.js";

function privateDirectory(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlinked directory: ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function atomicWrite(path: string, value: string | Uint8Array, mode: number): void {
  const directory = join(path, "..");
  privateDirectory(directory);
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temporary, value, { flag: "wx", mode });
  renameSync(temporary, path);
  chmodSync(path, mode);
}

function textFilename(title: string): string {
  const stem = title.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 80) || "note";
  return `${stem}-${sha256(title).slice(0, 12)}.md`;
}

function wake(config: BusinessWikiConfig, reason: string): void {
  const signal = join(config._brain_home, "state", "wakeup.signal");
  try {
    const descriptor = openSync(signal, "wx", 0o600);
    try {
      writeFileSync(descriptor, `${new Date().toISOString()} ${reason}\n`);
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export interface SourceReceipt {
  id: string;
  source_id: string;
  inserted: boolean;
  provenance_updated: boolean;
  content_hash: string;
  plaintext_authorized?: boolean;
}

export function remember(
  config: BusinessWikiConfig,
  store: Store,
  content: string,
  title: string,
  kind = "operation-record",
  options: { allowPlaintext?: boolean; correction?: { slug: string; hash: string; claim?: number; claim_id?: string } } = {},
): SourceReceipt {
  if (store.readOnly) throw new Error("remember requires a writable Store");
  const safeContent = options.allowPlaintext === true ? content : redactEvidence(content);
  const bytes = Buffer.from(safeContent, "utf8");
  const contentHash = sha256(bytes);
  const sourceId = `src-${contentHash.slice(0, 24)}`;
  const safeTitle = redactText(title).trim().slice(0, 300) || "note";
  const filename = textFilename(safeTitle);
  const lookup = store.connect();
  let current;
  try {current=lookup.prepare("SELECT content_hash,stored_path FROM sources WHERE id=?").get(sourceId);}
  finally {store.release(lookup);}
  if(current && current.content_hash!==contentHash) throw new Error("source id collision or corrupt replay");
  const rawDirectory = join(config._brain_home, "raw", "sources", sourceId);
  if(!current) privateDirectory(rawDirectory);
  const stored = join(rawDirectory, filename);
  if (!current && !existsSync(stored)) atomicWrite(stored, bytes, 0o400);
  const createdAt = utcNow();
  const originalUri = `memory://content/${contentHash}`;
  const storedPath = current ? String(current.stored_path) : relative(config._brain_home, stored);
  const metadata = { suffix: ".md", size_bytes: bytes.length,
    ...(options.correction ? { correction: options.correction } : {}),
    ...((options.allowPlaintext === true || plaintextDeclaration(content)) ? { plaintext_authorization: { version: 1, origin: options.allowPlaintext === true ? "explicit-remember" : "source-declaration", scope: "source-body", authorized_at: utcNow() } } : {}) };
  const manifest = join(rawDirectory, "manifest.json");
  if (!current && !existsSync(manifest)) {
    atomicWrite(
      manifest,
      `${JSON.stringify(
        {
          id: sourceId,
          kind,
          title: safeTitle,
          original_uri: originalUri,
          stored_path: storedPath,
          media_type: "text/markdown",
          content_hash: contentHash,
          extracted_text: safeContent,
          metadata,
          created_at: createdAt,
        },
        null,
        2,
      )}\n`,
      0o400,
    );
  }
  const database = store.connect();
  let inserted = false;
  let provenanceUpdated = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    const previous = database.prepare("SELECT content_hash FROM sources WHERE id=?").get(sourceId);
    if (previous && previous.content_hash!==contentHash) throw new Error("source id collision or corrupt replay");
    const sourceExisted = Boolean(previous);
    database
      .prepare(
        `INSERT OR IGNORE INTO sources(
           id, kind, title, original_uri, stored_path, media_type, content_hash,
           extracted_text, metadata_json, status, available_at, created_at
         ) VALUES(?, ?, ?, ?, ?, 'text/markdown', ?, ?, ?, 'queued', ?, ?)`,
      )
      .run(
        sourceId,
        kind,
        safeTitle,
        originalUri,
        storedPath,
        contentHash,
        safeContent,
        JSON.stringify(metadata),
        createdAt,
        createdAt,
      );
    inserted = !sourceExisted && Boolean(
      database.prepare("SELECT 1 FROM sources WHERE id=?").get(sourceId),
    );
    const originExisted = Boolean(
      database
        .prepare("SELECT 1 FROM source_origins WHERE source_id=? AND original_uri=?")
        .get(sourceId, originalUri),
    );
    database
      .prepare(
        `INSERT OR IGNORE INTO source_origins(
           source_id, original_uri, title, observed_at, source_version, metadata_json
         ) VALUES(?, ?, ?, ?, NULL, ?)`,
      )
      .run(sourceId, originalUri, safeTitle, createdAt, JSON.stringify({ requested_kind: kind }));
    provenanceUpdated = !originExisted;
    if(inserted) database.prepare("INSERT INTO sources_fts(source_id,title,text,search_blob) VALUES(?,?,?,?)")
      .run(sourceId,safeTitle,safeContent,searchBlob(safeTitle,safeContent));
    if (options.allowPlaintext === true || plaintextDeclaration(content)) {
      const changed = authorizeSource(database, sourceId, safeContent, safeTitle, createdAt);
      provenanceUpdated = provenanceUpdated || changed;
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original failure.
    }
    throw error;
  } finally {
    database.close();
  }
  if (inserted || provenanceUpdated) wake(config, `ts-remember ${sourceId}`);
  return {
    id: sourceId,
    source_id: sourceId,
    inserted,
    provenance_updated: provenanceUpdated,
    content_hash: contentHash,
    plaintext_authorized: options.allowPlaintext === true || store.evidenceRecords([sourceId])[0]?.plaintext_authorized === true,
  };
}

/** A correction is ordinary local evidence with a precise revision target.
 * Only the normal compiler, independent review and publisher can change it. */
export function proposeCorrection(store: Store, slug: string, content: string, revision?: string, claim?: number) {
  if (!content.trim() || Buffer.byteLength(content) > 1_000_000) throw new Error("Enter a correction of up to 1 MB.");
  const page = store.wikiPage(slug);
  if (!page?.content_hash) throw new Error("Unknown knowledge page.");
  if (revision !== undefined && revision !== page.content_hash) throw new Error("知识页已更新。请重新打开并核对要纠正的内容。");
  if (claim !== undefined && (!Number.isSafeInteger(claim) || claim < 1 || claim > page.claims.length)) throw new Error("Unknown claim on this revision.");
  const correction = { slug, hash: page.content_hash, ...(claim === undefined ? {} :
    { claim, claim_id: uuid5Url(`${slug}:${page.claims[claim - 1]!.text}`) }) };
  const target = claim === undefined ? "" : `\nClaim ${claim}: ${page.claims[claim - 1]!.text}`;
  const text = `Proposed correction for [[${slug}]] @ ${page.content_hash}.${target}\n\n${content}`;
  const receipt = remember(store.config, store, text, `Correction · ${page.title}`, "correction", { correction });
  const notice = store.pageRecordsBySlugs([slug]).get(slug)?.review;
  return { ...receipt, correction, published: false, pending: notice?.kind === "pending_correction" };
}
