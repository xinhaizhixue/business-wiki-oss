import { authorizeSource, plaintextDeclaration, redactEvidence } from "./storage-policy.js";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { extractMedia, MAX_EXTRACTED_CHARS, mimeType, SUPPORTED_SUFFIXES } from "./media.js";
import { ensureSourceMaterialized } from "./physical-storage.js";
import { Store } from "./store.js";
import { atomicWrite, ensureWakeSignal, redactText, sha256, stableJson, utcNow, within } from "./util.js";

export interface SourceReceipt {
  plaintext_authorized?: boolean;
  id: string;
  source_id: string;
  inserted: boolean;
  provenance_updated: boolean;
  observation_id?: string;
  content_hash: string;
  stored_path: string;
  visual_assets: number;
}

function safeFilename(value: string, fallback: string): string {
  const name = basename(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  // A non-Latin stem may sanitize to just ".pdf". Node treats that as
  // a dotfile with no extension. Retain the already validated suffix.
  return name && extname(name) ? name : fallback;
}

function privateDirectory(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlinked directory: ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function git(root: string, ...args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync("git", ["--no-optional-locks", "-C", root, ...args], {
    encoding: "utf8",
    timeout: 8_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function repositoryRoots(config: BusinessWikiConfig): Array<{ id: string; path: string }> {
  const roots: Array<{ id: string; path: string }> = [];
  if (Array.isArray(config.roots)) {
    for (const [index, raw] of config.roots.entries()) {
      const id = String(raw.id ?? raw.name ?? `root-${index + 1}`);
      const configured = String(raw.path ?? raw.root ?? id);
      roots.push({ id, path: realpathSync(isAbsolute(configured) ? configured : resolve(config._workspace_root, configured)) });
    }
  }
  if (roots.length === 0 && Array.isArray(config.repositories)) {
    for (const value of config.repositories) {
      const configured = String(value);
      const path = isAbsolute(configured) ? configured : resolve(config._workspace_root, configured);
      if (existsSync(path)) roots.push({ id: basename(path), path: realpathSync(path) });
    }
  }
  return roots;
}

function observeLocalSource(
  config: BusinessWikiConfig,
  store: Store,
  sourceId: string,
  originalUri: string,
  contentHash: string,
  observedAt: string,
): Record<string, unknown> | null {
  if (originalUri.includes("://") || !existsSync(originalUri)) return null;
  let path: string;
  try {
    path = realpathSync(originalUri);
  } catch {
    return null;
  }
  if (!lstatSync(path).isFile() || sha256(readFileSync(path)) !== contentHash) return null;
  let repository: string | null = null;
  let repoPath: string | null = null;
  let branch: string | null = null;
  let baseCommit: string | null = null;
  let repoDirty: boolean | null = null;
  let pathState = "legacy-unbound";
  let gitBlobOid: string | null = null;
  for (const root of repositoryRoots(config)) {
    if (!within(path, root.path)) continue;
    repository = root.id;
    repoPath = relative(root.path, path).split("\\").join("/");
    const commit = git(root.path, "rev-parse", "HEAD");
    const branchResult = git(root.path, "symbolic-ref", "--quiet", "--short", "HEAD");
    const status = git(root.path, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=dirty", "--", repoPath);
    baseCommit = commit.status === 0 && /^[0-9a-f]{40}$/i.test(commit.stdout.trim()) ? commit.stdout.trim().toLocaleLowerCase() : "unknown";
    branch = branchResult.status === 0 ? branchResult.stdout.trim() : "detached";
    repoDirty = status.status === 0 ? Boolean(status.stdout.trim()) : null;
    if (status.status === 0 && status.stdout.startsWith("??")) pathState = "untracked";
    else if (status.status === 0 && status.stdout.trim()) pathState = "modified";
    else {
      const tracked = git(root.path, "ls-files", "--error-unmatch", "--", repoPath);
      if (tracked.status === 0) {
        pathState = "clean";
        const blob = git(root.path, "rev-parse", `HEAD:${repoPath}`);
        if (blob.status === 0 && /^[0-9a-f]{40,64}$/i.test(blob.stdout.trim())) gitBlobOid = blob.stdout.trim().toLocaleLowerCase();
      } else pathState = "untracked";
    }
    break;
  }
  const originId = `org-${sha256(path).slice(0, 24)}`;
  const identity = {
    source_id: sourceId,
    origin_id: originId,
    original_uri: path,
    repository,
    repo_path: repoPath,
    branch,
    base_commit: baseCommit,
    repo_dirty: repoDirty,
    path_state: pathState,
    git_blob_oid: gitBlobOid,
    content_hash: contentHash,
  };
  const observation = { id: `obs-${sha256(stableJson(identity)).slice(0, 24)}`, ...identity, observed_at: observedAt };
  return { ...observation, inserted: store.recordSourceObservation(observation) };
}

export async function storeBytes(
  config: BusinessWikiConfig,
  store: Store,
  data: Uint8Array,
  options: {
    filename: string;
    allowPlaintext?: boolean;
    originalUri: string;
    kind?: string;
    title?: string;
    metadata?: Record<string, unknown>;
    createdAt?: string;
    observeLocal?: boolean;
    extractedText?: string;
    mediaType?: string;
  },
): Promise<SourceReceipt> {
  if (data.byteLength > Number((config.ingest as Record<string, unknown> | undefined)?.max_source_bytes ?? 100 * 1024 * 1024)) {
    throw new Error("source exceeds configured size limit");
  }
  const contentHash = sha256(data);
  const sourceId = `src-${contentHash.slice(0, 24)}`;
  const suffix = extname(options.filename).toLocaleLowerCase();
  if (!SUPPORTED_SUFFIXES.has(suffix)) throw new Error(`unsupported source type: ${suffix || "<none>"}`);
  // A source ID identifies immutable bytes. Multiple filenames and URLs
  // belong to origin history, not duplicate copies of those bytes.
  const lookup=store.connect();
  let existing;
  try { existing=lookup.prepare("SELECT stored_path,content_hash FROM sources WHERE id=?").get(sourceId); }
  finally {store.release(lookup);}
  if(existing && existing.content_hash!==contentHash) throw new Error("source id collision or corrupt replay");
  const original=existing ? await ensureSourceMaterialized(config,store,sourceId):null;
  const rawDirectory = join(config._brain_home, "raw", "sources", sourceId);
  privateDirectory(rawDirectory);
  const filename = safeFilename(options.filename, `source${suffix}`);
  const safeName = filename.toLowerCase()==="manifest.json" ? "source.json" : filename;
  const stored = original || join(rawDirectory, safeName);
  if (!existsSync(stored)) atomicWrite(stored, data, 0o400);
  else if(!lstatSync(stored).isFile() || sha256(readFileSync(stored))!==contentHash) throw new Error("stored source failed integrity check");
  const storedPath = relative(config._brain_home, stored);
  let extraction;
  try {
    extraction = await extractMedia(config, data, safeName, rawDirectory, storedPath);
  } catch (error) {
    extraction = {
      text: "",
      metadata: {
        suffix,
        size_bytes: data.byteLength,
        extraction_error: redactText(`${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`).slice(0, 2000),
        needs_visual_inspection: true,
      },
    };
  }
  const metadata = { ...(options.metadata ?? {}), ...extraction.metadata };
  const originalText = options.extractedText ?? extraction.text;
  const extractedText = (options.allowPlaintext === true ? originalText : redactEvidence(originalText)).slice(0, MAX_EXTRACTED_CHARS);
  if (originalText.length > MAX_EXTRACTED_CHARS) Object.assign(metadata, { text_truncated: true, text_total_chars: originalText.length });
  const createdAt = options.createdAt ?? utcNow();
  const title = redactText(options.title ?? options.filename.replace(new RegExp(`${suffix.replace(".", "\\.")}$`, "i"), "")).trim().slice(0, 300) || "evidence";
  const originalUri = redactText(options.originalUri).slice(0, 4_096);
  const record = {
    id: sourceId,
    kind: String(options.kind ?? "document").slice(0, 80),
    title,
    original_uri: originalUri,
    stored_path: storedPath,
    media_type: String(options.mediaType ?? mimeType(safeName)).slice(0, 200),
    content_hash: contentHash,
    extracted_text: extractedText,
    metadata,
    created_at: createdAt,
  };
  const manifest = join(rawDirectory, "manifest.json");
  if (!existsSync(manifest)) atomicWrite(manifest, `${JSON.stringify(record, null, 2)}\n`, 0o400);
  const originDirectory = join(rawDirectory, "origins");
  privateDirectory(originDirectory);
  const sourceVersion = String(metadata.source_version ?? "").slice(0, 300);
  const originIdentity = stableJson({ original_uri: originalUri, source_version: sourceVersion, title, requested_kind: record.kind });
  const originPath = join(originDirectory, `${sha256(originIdentity).slice(0, 20)}.json`);
  if (!existsSync(originPath)) {
    atomicWrite(
      originPath,
      `${JSON.stringify(
        {
          source_id: sourceId,
          original_uri: originalUri,
          title,
          requested_kind: record.kind,
          observed_at: createdAt,
          ...(sourceVersion ? { source_version: sourceVersion } : {}),
        },
        null,
        2,
      )}\n`,
      0o400,
    );
  }
  const queued = store.enqueueSource(record);
  let provenanceUpdated = queued.provenance_updated;
  if (options.allowPlaintext === true || plaintextDeclaration(extractedText)) {
    const database = store.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      const changed = authorizeSource(database, sourceId, extractedText, title, createdAt);
      provenanceUpdated = provenanceUpdated || changed;
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    } finally { database.close(); }
  }
  let observationId: string | undefined;
  if (options.observeLocal !== false) {
    const observation = observeLocalSource(config, store, sourceId, originalUri, contentHash, createdAt);
    if (observation) {
      observationId = String(observation.id);
      provenanceUpdated ||= Boolean(observation.inserted);
    }
  }
  if (queued.inserted || provenanceUpdated) ensureWakeSignal(config._brain_home, `source-added ${sourceId}`);
  return {
    id: sourceId,
    source_id: sourceId,
    inserted: queued.inserted,
    provenance_updated: provenanceUpdated,
    ...(observationId ? { observation_id: observationId } : {}),
    content_hash: contentHash,
    plaintext_authorized: store.evidenceRecords([sourceId])[0]?.plaintext_authorized === true,
    stored_path: storedPath,
    visual_assets: Array.isArray(metadata.visual_assets) ? metadata.visual_assets.length : 0,
  };
}

export async function addPath(
  config: BusinessWikiConfig,
  store: Store,
  sourcePath: string,
  options: { kind?: string; title?: string; allowPlaintext?: boolean } = {},
): Promise<SourceReceipt[]> {
  const path = realpathSync(resolve(sourcePath));
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) throw new Error("source path must not be a symlink");
  if (metadata.isDirectory()) {
    const results: SourceReceipt[] = [];
    const walk = async (directory: string): Promise<void> => {
      for (const name of readdirSync(directory).sort()) {
        const child = join(directory, name);
        const childMetadata = lstatSync(child);
        if (childMetadata.isSymbolicLink()) continue;
        if (childMetadata.isDirectory()) await walk(child);
        else if (childMetadata.isFile() && SUPPORTED_SUFFIXES.has(extname(child).toLocaleLowerCase())) {
          results.push(...(await addPath(config, store, child, { ...(options.kind === undefined ? {} : { kind: options.kind }), allowPlaintext: options.allowPlaintext === true })));
        }
      }
    };
    await walk(path);
    return results;
  }
  if (!metadata.isFile()) throw new Error("source path must be a regular file or directory");
  return [
    await storeBytes(config, store, readFileSync(path), {
      filename: basename(path),
      allowPlaintext: options.allowPlaintext === true,
      originalUri: path,
      ...(options.kind === undefined ? {} : { kind: options.kind }),
      ...(options.title === undefined ? {} : { title: options.title }),
    }),
  ];
}

export async function addText(
  config: BusinessWikiConfig,
  store: Store,
  text: string,
  title: string,
  kind = "note",
  options: { allowPlaintext?: boolean } = {},
): Promise<SourceReceipt> {
  const safeText = options.allowPlaintext === true ? text : redactEvidence(text);
  const safeTitle = redactText(title).trim().slice(0, 300) || "note";
  const contentHash = sha256(safeText);
  const stem = safeTitle.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "note";
  return storeBytes(config, store, Buffer.from(safeText, "utf8"), {
    filename: `${stem}-${sha256(safeTitle).slice(0, 12)}.md`,
    allowPlaintext: options.allowPlaintext === true,
    originalUri: `memory://content/${contentHash}`,
    kind,
    title: safeTitle,
    observeLocal: false,
  });
}

export async function addUploadedBytes(
  config: BusinessWikiConfig,
  store: Store,
  data: Uint8Array,
  filename: string,
  options: { title?: string; kind?: string } = {},
): Promise<SourceReceipt> {
  const contentHash = sha256(data);
  return storeBytes(config, store, data, {
    filename,
    originalUri: `memory://upload/${contentHash}`,
    ...(options.title === undefined ? {} : { title: options.title }),
    kind: options.kind ?? "document",
    observeLocal: false,
  });
}

export function externalEvidenceTitle(title: string): string {
  return redactText(title).trim().slice(0, 300) || "external evidence";
}

export async function ingestExternalText(
  config: BusinessWikiConfig,
  store: Store,
  text: string,
  options: { title: string; kind: string; originalUri: string; metadata?: Record<string, unknown>; allowPlaintext?: boolean },
): Promise<SourceReceipt> {
  const safe = options.allowPlaintext === true ? text : redactEvidence(text);
  const title = externalEvidenceTitle(options.title);
  const stem = title.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "external";
  return storeBytes(config, store, Buffer.from(safe, "utf8"), {
    filename: `${stem}-${sha256(title).slice(0, 12)}.md`,
    allowPlaintext: options.allowPlaintext === true,
    originalUri: options.originalUri,
    kind: options.kind,
    title,
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    observeLocal: false,
  });
}

export async function addUrl(
  config: BusinessWikiConfig,
  store: Store,
  url: string,
  title?: string,
  options: { allowPlaintext?: boolean } = {},
): Promise<SourceReceipt> {
  const parsed = new URL(url);
  if (!new Set(["https:", "http:"]).has(parsed.protocol)) throw new Error("source URL must use http or https");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let data: Uint8Array;
  let type: string;
  try {
    const response = await fetch(parsed, {
      redirect: "follow",
      headers: { "user-agent": "BusinessWiki/0.2 (+local knowledge importer)" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`source fetch failed with HTTP ${response.status}`);
    type = (response.headers.get("content-type") ?? "text/html").split(";", 1)[0]?.trim() || "text/html";
    // Bound the decoded stream, including chunked and compressed responses.
    // Keep the timeout active until the last byte, not just the headers.
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (reader) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 10_000_000) throw new Error("source exceeds 10 MB URL limit");
      chunks.push(part.value);
    }
    data = Buffer.concat(chunks, length);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const extensions: Record<string, string> = {
    "text/html": ".html",
    "text/plain": ".txt",
    "text/markdown": ".md",
    "application/json": ".json",
    "application/pdf": ".pdf",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
  };
  const suffix = extensions[type] ?? ".html";
  return storeBytes(config, store, data, {
    filename: `${title || "web-source"}${suffix}`,
    allowPlaintext: options.allowPlaintext === true,
    originalUri: parsed.toString(),
    kind: "web",
    ...(title === undefined ? {} : { title }),
    mediaType: type,
    observeLocal: false,
  });
}
