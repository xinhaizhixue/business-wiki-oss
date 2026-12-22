import { VERSION } from "./version.js";
import { randomBytes } from "node:crypto";
import { basename, extname, join, posix } from "node:path";
import type { SQLInputValue } from "node:sqlite";

import JSZip from "jszip";

import type { BusinessWikiConfig, WikiPage } from "./contracts.js";
import { ExclusiveLease } from "./lease.js";
import { storedMediaName, SUPPORTED_SUFFIXES } from "./media.js";
import { exportSourceBytes } from "./physical-storage.js";
import { storeBytes } from "./ingest.js";
import { Store } from "./store.js";
import { writeEventRaw, type SpooledEvent } from "./spool.js";
import { ensureWakeSignal, redactText, redactValue, sha256, stableJson, utcNow } from "./util.js";

const FORMAT_NAME = "business-wiki-knowledge-package";
const FORMAT_VERSION = 1;
export const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_MEMBER_BYTES = 128 * 1024 * 1024;
const MAX_RECORDS = 50_000;
const CLIPBOARD_PREFIX = "BUSINESS-WIKI-PACKAGE-V1:";

type Row = Record<string, SQLInputValue>;

export interface KnowledgePackage {
  raw: Uint8Array;
  sha256: string;
  manifest: Record<string, unknown>;
  sources: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  pages: WikiPage[];
  blobs: Map<string, Uint8Array>;
}

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function jsonLines(values: Array<Record<string, unknown>>): Uint8Array {
  return Buffer.from(values.length > 0 ? `${values.map((value) => stableJson(redactValue(value))).join("\n")}\n` : "", "utf8");
}

function readJsonLines(value: Uint8Array, context: string): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const [index, line] of Buffer.from(value).toString("utf8").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    if (Buffer.byteLength(line) > 8 * 1024 * 1024) throw new Error(`${context} line ${index + 1} exceeds safe limit`);
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${context} line ${index + 1} must be an object`);
    result.push(parsed as Record<string, unknown>);
    if (result.length > MAX_RECORDS) throw new Error(`${context} contains too many records`);
  }
  return result;
}

function archiveBlobPath(sourceId: string, storedPath: string): string {
  const name = basename(storedPath).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120) || "source.txt";
  return `blobs/${sourceId}/${name}`;
}

function references(page: WikiPage): string[] {
  return [
    ...page.sources.map((source) => source.source_id),
    ...(page.applicability?.evidence ?? []).map(ref=>ref.source_id),
    ...page.claims.flatMap((claim) => claim.evidence.map((evidence) => evidence.source_id)),
  ];
}

export async function buildPackage(
  config: BusinessWikiConfig,
  store: Store,
  options: { scopes?: Set<string>; includeEvents?: boolean } = {},
): Promise<Uint8Array> {
  const scopes = options.scopes;
  const includeEvents = options.includeEvents ?? true;
  const {pages,sourceRows,eventRows,origins,observations}=store.readSnapshot(view=>{
  const pages = [...view.currentWikiPages().values()].filter((page) => !scopes || scopes.has(page.memory_scope));
  const selectedReferences = scopes ? new Set(pages.flatMap(references)) : null;
  const sourceIds = selectedReferences ? [...selectedReferences].filter((id) => id.startsWith("src-")) : null;
  const eventIds = selectedReferences ? [...selectedReferences].filter((id) => id.startsWith("evt-")) : null;
  const database = view.connect();
  let sourceRows: Row[] = [];
  let eventRows: Row[] = [];
  try {
    if (sourceIds === null) sourceRows = database.prepare("SELECT * FROM sources ORDER BY created_at,id").all() as Row[];
    else if (sourceIds.length > 0) {
      sourceRows = database.prepare("SELECT * FROM sources WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at,id").all(JSON.stringify(sourceIds)) as Row[];
    }
    if (includeEvents) {
      if (eventIds === null) eventRows = database.prepare("SELECT * FROM events ORDER BY created_at,id").all() as Row[];
      else if (eventIds.length > 0) {
        eventRows = database.prepare("SELECT * FROM events WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at,id").all(JSON.stringify(eventIds)) as Row[];
      }
    }
  } finally {
    view.release(database);
  }
  if ([sourceRows.length, eventRows.length, pages.length].some((count) => count > MAX_RECORDS)) throw new Error("knowledge package contains too many records");
  const ids = sourceRows.map((row) => text(row.id));
  return {pages,sourceRows,eventRows,origins:view.sourceOrigins(ids),observations:view.sourceObservations(ids)};
  });
  const sourceRecords: Array<Record<string, unknown>> = [];
  const blobs = new Map<string, Uint8Array>();
  let expandedBytes = 0;
  for (const row of sourceRows) {
    const sourceId = text(row.id);
    const storedPath = text(row.stored_path);
    const bytes = await exportSourceBytes(store,sourceId,storedPath);
    const contentHash = sha256(bytes);
    if (contentHash !== text(row.content_hash)) throw new Error(`source integrity mismatch while exporting: ${sourceId}`);
    if (bytes.byteLength > MAX_MEMBER_BYTES) throw new Error(`source ${sourceId} exceeds package member limit`);
    expandedBytes += bytes.byteLength;
    if (expandedBytes > MAX_UNCOMPRESSED_BYTES) throw new Error("knowledge package expands beyond safe limit");
    const filename = storedMediaName(storedPath);
    const blob = archiveBlobPath(sourceId, filename);
    blobs.set(blob, bytes);
    sourceRecords.push({
      source_id: sourceId,
      kind: text(row.kind),
      title: text(row.title),
      original_uri: text(row.original_uri),
      media_type: text(row.media_type),
      content_hash: contentHash,
      filename,
      blob,
      extracted_text: text(row.extracted_text),
      metadata: parseObject(row.metadata_json),
      created_at: text(row.created_at),
      origins: origins.get(sourceId) ?? [],
      observations: observations.get(sourceId) ?? [],
    });
  }
  const eventRecords = eventRows.map((row) => ({
    event_id: text(row.id),
    capture_schema_version: 2,
    event_type: text(row.event_type),
    session_id: row.session_id == null ? null : text(row.session_id),
    cwd: text(row.cwd),
    payload: parseObject(row.payload_json),
    priority: Number(row.priority ?? 0),
    created_at: text(row.created_at),
  }));
  const records = new Map<string, Uint8Array>([
    ["sources.jsonl", jsonLines(sourceRecords)],
    ["events.jsonl", jsonLines(eventRecords)],
    ["snapshot/pages.jsonl", jsonLines(pages as unknown as Array<Record<string, unknown>>)],
  ]);
  for (const [name, value] of records) {
    if (value.byteLength > MAX_MEMBER_BYTES) throw new Error(`${name} exceeds package member limit`);
    expandedBytes += value.byteLength;
    if (expandedBytes>MAX_UNCOMPRESSED_BYTES) throw new Error("knowledge package expands beyond safe limit");
  }
  const packageId = `bwp-${sha256(stableJson({ created_at: utcNow(), workspace: config.workspace?.name ?? "", nonce: randomBytes(16).toString("hex") })).slice(0, 24)}`;
  const manifest: Record<string, unknown> = {
    format: FORMAT_NAME,
    format_version: FORMAT_VERSION,
    package_id: packageId,
    created_at: utcNow(),
    exporter_version: VERSION,
    workspace: { name: redactText(String(config.workspace?.name ?? "")).slice(0, 300) },
    export_policy: {
      scopes: scopes ? [...scopes].sort() : ["all"],
      events_included: includeEvents,
      evidence_selected_by_compiled_page: Boolean(scopes),
    },
    counts: { sources: sourceRecords.length, events: eventRecords.length, pages_snapshot: pages.length, blobs: blobs.size },
    files: Object.fromEntries([...records].map(([name, value]) => [name, { sha256: sha256(value), size: value.byteLength }])),
    import_policy: {
      compiled_pages_are_snapshot_only: true,
      existing_rows_are_never_overwritten: true,
      same_origin_new_content_is_preserved_as_a_revision: true,
    },
  };
  const zip = new JSZip();
  zip.file("manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [name, value] of records) zip.file(name, value, { createFolders: false });
  for (const [name, value] of blobs) zip.file(name, value, { createFolders: false });
  const raw = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 6 }, platform: "UNIX" });
  if (raw.byteLength > MAX_PACKAGE_BYTES) throw new Error("knowledge package exceeds safe package limit");
  return raw;
}

function safeMember(name: string): boolean {
  const normalized = posix.normalize(name);
  return Boolean(name) && !name.startsWith("/") && !name.includes("\\") && normalized === name && !normalized.startsWith("../");
}

export async function readPackage(input: Uint8Array | string): Promise<KnowledgePackage> {
  // stdin and files arrive as bytes, including when an exported clipboard
  // value is piped in. Only an explicit text marker can switch a byte stream
  // away from the native ZIP path. Never decode an entire binary package.
  if (typeof input !== "string") {
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (bytes.toString("utf8", 0, 128).trimStart().startsWith(CLIPBOARD_PREFIX)) {
      if (bytes.byteLength > 4 * Math.ceil(MAX_PACKAGE_BYTES / 3) + 4096)
        throw new Error("knowledge package exceeds safe package limit");
      input = bytes.toString("utf8");
    }
  }
  const encoded = typeof input === "string" ? input.trim() : "";
  const raw = typeof input === "string"
    ? Buffer.from(encoded.startsWith(CLIPBOARD_PREFIX) ? encoded.slice(CLIPBOARD_PREFIX.length) : encoded, "base64")
    : input;
  if (raw.byteLength > MAX_PACKAGE_BYTES) throw new Error("knowledge package exceeds safe package limit");
  // Inspect declared sizes before CRC expansion. Retain the ordinary CRC,
  // per-member and total checks on decoded bytes as separate gates.
  const header=await JSZip.loadAsync(raw,{createFolders:false});
  let declared=0;
  for (const [key,entry] of Object.entries(header.files)) {
    const size=(entry as unknown as {_data?:{uncompressedSize?:number}})._data?.uncompressedSize;
    if(!safeMember(key) || (entry.unsafeOriginalName && entry.unsafeOriginalName!==key))
      throw new Error("knowledge package contains unsafe member paths");
    if(entry.dir) continue;
    // JSZip represents an empty file as an immediate empty promise.
    if(size==null && (await entry.async("uint8array")).length===0) continue;
    if(size==null || !Number.isSafeInteger(size) || size<0 || size>MAX_MEMBER_BYTES ||
       (declared+=size)>MAX_UNCOMPRESSED_BYTES+1024*1024) throw new Error("knowledge package expands beyond safe limit");
  }
  const zip = await JSZip.loadAsync(raw, { checkCRC32: true, createFolders: false });
  const names = Object.keys(zip.files);
  if (names.some((name) => !safeMember(name))) throw new Error("knowledge package contains unsafe member paths");
  const required = ["manifest.json", "sources.jsonl", "events.jsonl", "snapshot/pages.jsonl"];
  if (required.some((name) => !zip.file(name))) throw new Error("knowledge package is missing required records");
  if (names.some((name) => !required.includes(name) && !name.startsWith("blobs/") && !zip.files[name]?.dir)) {
    throw new Error("knowledge package contains unsupported members");
  }
  const manifest = JSON.parse(await zip.file("manifest.json")!.async("string")) as Record<string, unknown>;
  if (manifest.format !== FORMAT_NAME || manifest.format_version !== FORMAT_VERSION || !/^bwp-[0-9a-f]{24}$/.test(text(manifest.package_id))) {
    throw new Error("unsupported Business Wiki package format");
  }
  if (!Number.isFinite(Date.parse(text(manifest.created_at)))) throw new Error("knowledge package timestamp is invalid");
  const fileManifest = manifest.files as Record<string, { sha256?: string; size?: number }>;
  const payloads = new Map<string, Uint8Array>();
  let expanded = 0;
  for (const name of required.slice(1)) {
    const value = await zip.file(name)!.async("uint8array");
    expanded += value.byteLength;
    const expected = fileManifest?.[name];
    if (!expected || expected.sha256 !== sha256(value) || expected.size !== value.byteLength) throw new Error(`knowledge package record checksum failed: ${name}`);
    payloads.set(name, value);
  }
  const sources = readJsonLines(payloads.get("sources.jsonl")!, "sources.jsonl");
  const events = readJsonLines(payloads.get("events.jsonl")!, "events.jsonl");
  const pages = readJsonLines(payloads.get("snapshot/pages.jsonl")!, "snapshot/pages.jsonl") as unknown as WikiPage[];
  const unique = (values: Array<Record<string, unknown>>, key: string, label: string): void => {
    const ids = values.map((value) => text(value[key]));
    if (new Set(ids).size !== ids.length) throw new Error(`knowledge package contains duplicate ${label} records`);
  };
  unique(sources, "source_id", "source");
  unique(events, "event_id", "event");
  unique(pages as unknown as Array<Record<string, unknown>>, "slug", "page snapshot");
  for (const event of events) {
    if (!/^evt-[a-zA-Z0-9_-]{1,160}$/.test(text(event.event_id)) || !/^\d{4}-\d{2}-\d{2}T/.test(text(event.created_at)) ||
      !Number.isFinite(Date.parse(text(event.created_at))) || !Number.isInteger(event.priority) ||
      typeof event.event_type!=="string" || !event.payload || typeof event.payload!=="object" || Array.isArray(event.payload))
      throw new Error("knowledge package event record is invalid");
  }
  const blobs = new Map<string, Uint8Array>();
  const observationIds=new Set<string>();
  for (const source of sources) {
    const sourceId = text(source.source_id);
    const blob = text(source.blob);
    if (!/^src-[0-9a-f]{24}$/.test(sourceId) || !blob.startsWith(`blobs/${sourceId}/`) || blobs.has(blob)) throw new Error("knowledge package source records are invalid");
    if (!SUPPORTED_SUFFIXES.has(extname(text(source.filename)).toLowerCase())) throw new Error("unsupported imported source type");
    for(const key of ["origins","observations"]) if(source[key]!==undefined &&
        (!Array.isArray(source[key]) || source[key].some(value=>!value || typeof value!=="object" || value.source_id!==sourceId)))
      throw new Error("knowledge package provenance does not match the source");
    for(const item of Array.isArray(source.observations) ? source.observations:[]) {
      if(!item.id || observationIds.has(item.id) || item.content_hash!==source.content_hash)
        throw new Error("knowledge package observation is inconsistent");
      observationIds.add(item.id);
    }
    const file = zip.file(blob);
    if (!file) throw new Error("knowledge package source blobs are incomplete");
    const data = await file.async("uint8array");
    expanded += data.byteLength;
    if (data.byteLength > MAX_MEMBER_BYTES || expanded > MAX_UNCOMPRESSED_BYTES || sha256(data) !== source.content_hash) {
      throw new Error(`knowledge package blob checksum failed: ${sourceId}`);
    }
    if (`src-${sha256(data).slice(0, 24)}` !== sourceId) throw new Error(`knowledge package source identity failed: ${sourceId}`);
    blobs.set(blob, data);
  }
  if (names.some(name=>name.startsWith("blobs/") && !zip.files[name]?.dir && !blobs.has(name))) throw new Error("unreferenced source blob in package");
  const counts = manifest.counts as Record<string, unknown>;
  if (Number(counts.sources) !== sources.length || Number(counts.events) !== events.length || Number(counts.pages_snapshot) !== pages.length || Number(counts.blobs) !== blobs.size) {
    throw new Error("knowledge package count mismatch");
  }
  return { raw, sha256: sha256(raw), manifest, sources, events, pages, blobs };
}

function eventIdentity(value: Record<string, unknown>): string {
  return stableJson(redactValue({
    event_type: value.event_type,
    session_id: value.session_id ?? null,
    cwd: value.cwd ?? "",
    payload: value.payload ?? {},
    priority: Number(value.priority ?? 0),
  }));
}

export function previewPackage(store: Store, knowledgePackage: KnowledgePackage) {
  return store.readSnapshot(view=>previewInSnapshot(view,knowledgePackage));
}

function previewInSnapshot(store:Store,knowledgePackage:KnowledgePackage) {
  const database = store.connect();
  const ids=knowledgePackage.sources.map(source=>text(source.source_id));
  const origins=store.sourceOrigins(ids);
  const observations=store.sourceObservations(ids);
  const potentialConflicts:Array<Record<string,unknown>>=[];
  const target={name:store.config.workspace?.name ?? "本地知识库",generation:store.getState("current_generation")};
  const sizeLimit=Number((store.config.ingest as Record<string,unknown>|undefined)?.max_source_bytes ?? 100*1024*1024);
  const queuedIds=new Set<string>();
  let pageConflicts=0,sourceVersions=0;
  const retainedVersions: Array<[string,string]> = [];
  const hardConflicts: Array<Record<string, unknown>> = [];
  let newSources = 0;
  let duplicateSources = 0;
  let newEvents = 0;
  let duplicateEvents = 0;
  let provenanceUpdates = 0;
  let newObservations = 0;
  let duplicateObservations = 0;
  try {
    const incoming=new Map(knowledgePackage.pages.map(p=>[p.slug,p.content_hash]));
    for(const row of database.prepare("SELECT slug,content_hash FROM pages WHERE slug IN (SELECT value FROM json_each(?)) ORDER BY slug")
      .iterate(JSON.stringify([...incoming.keys()]))) {
      const slug=text(row.slug);
      if (incoming.get(slug)!==row.content_hash) {
        pageConflicts++;
        if(potentialConflicts.length<30) potentialConflicts.push({kind:"page-snapshot-difference",id:slug,resolution:"保留本库结论，导入的页面快照只供核对"});
      }
    }
    const uris=new Set<string>();
    for(const source of knowledgePackage.sources) {
      uris.add(text(source.original_uri));
      for (const item of Array.isArray(source.origins)?source.origins:[]) uris.add(text(item.original_uri));
    }
    const byUri=new Map<string,Set<string>>();
    const query=database.prepare(`WITH wanted AS (SELECT value FROM json_each(?))
      SELECT original_uri,source_id FROM source_origins WHERE original_uri IN wanted
      UNION SELECT original_uri,id FROM sources WHERE original_uri IN wanted ORDER BY 1,2`);
    for(const row of query.iterate(JSON.stringify([...uris]))) {
      const uri=text(row.original_uri),id=text(row.source_id);
      if(!uri) continue;
      const known=byUri.get(uri) ?? new Set<string>();
      known.add(id);byUri.set(uri,known);retainedVersions.push([uri,id]);
    }
    const existingSource=database.prepare("SELECT content_hash FROM sources WHERE id=?");
    const existingEvent=database.prepare("SELECT * FROM events WHERE id=?");
    const observationOwner=database.prepare("SELECT source_id FROM source_observations WHERE id=?");
    for (const source of knowledgePackage.sources) {
      const id = text(source.source_id);
      const existing = existingSource.get(id) as Row | undefined;
      const addresses=new Set([text(source.original_uri),...(Array.isArray(source.origins) ? source.origins.map(row=>text(row.original_uri)):[])]);
      for(const uri of addresses) {
        if(!uri) continue;
        const current=byUri.get(uri) ?? new Set<string>();
        if(current.size && !current.has(id)) {
          sourceVersions++;
          if(potentialConflicts.length<30) potentialConflicts.push({kind:"same-origin-new-content",id,original_uri:redactText(uri),resolution:"保留旧版，单独复核新版"});
        }
        current.add(id);
        byUri.set(uri,current);
      }
      if (!existing && (knowledgePackage.blobs.get(text(source.blob))?.byteLength ?? Infinity)>sizeLimit)
        hardConflicts.push({kind:"source-size",id,resolution:"超出本库单份资料大小限制"});
      if (!existing) {newSources += 1;queuedIds.add(id);}
      else if (text(existing.content_hash) === source.content_hash) duplicateSources += 1;
      else hardConflicts.push({ kind: "source-id-conflict", id, resolution: "reject immutable identity collision" });
      const knownOrigins = origins.get(id) ?? [];
      for (const raw of Array.isArray(source.origins) ? source.origins : []) {
        const origin = raw as Record<string, unknown>;
        if (existing && !knownOrigins.some((item) => item.original_uri === origin.original_uri && item.title===origin.title &&
            (!origin.source_version || item.source_version === origin.source_version))) {provenanceUpdates += 1;queuedIds.add(id);}
      }
      const knownObservations = observations.get(id) ?? [];
      for (const raw of Array.isArray(source.observations) ? source.observations : []) {
        const observation = raw as Record<string, unknown>;
        const existingObservation = knownObservations.find((item) => item.id === observation.id);
        if (!existingObservation && observationOwner.get(text(observation.id)))
          hardConflicts.push({kind:"observation-id-conflict",id:observation.id,resolution:"该记录已经属于其他资料"});
        else if (!existingObservation) {newObservations += 1;queuedIds.add(id);}
        else if (stableJson(existingObservation) === stableJson(observation)) duplicateObservations += 1;
        else hardConflicts.push({ kind: "observation-id-conflict", id: observation.id, resolution: "reject immutable identity collision" });
      }
    }
    for (const event of knowledgePackage.events) {
      const id = text(event.event_id);
      const existing = existingEvent.get(id) as Row | undefined;
      if (!existing) newEvents += 1;
      else {
        const current = {
          event_type: text(existing.event_type),
          session_id: existing.session_id == null ? null : text(existing.session_id),
          cwd: text(existing.cwd),
          payload: parseObject(existing.payload_json),
          priority: Number(existing.priority ?? 0),
        };
        if (eventIdentity(current) === eventIdentity(event)) duplicateEvents += 1;
        else hardConflicts.push({ kind: "event-id-conflict", id, resolution: "reject immutable identity collision" });
      }
    }
  } finally {
    store.release(database);
  }
  const preview = {
    target,potential_conflicts:potentialConflicts,
    package: packageReceipt(knowledgePackage.raw, knowledgePackage.manifest),
    safe_to_apply: hardConflicts.length === 0,
    plan: {
      new_sources: newSources,
      duplicate_sources: duplicateSources,
      provenance_updates: provenanceUpdates,
      new_observations: newObservations,
      duplicate_observations: duplicateObservations,
      new_events: newEvents,
      duplicate_events: duplicateEvents,
      page_snapshot_conflicts: pageConflicts,
      hard_conflicts: hardConflicts.length,
      potential_source_versions:sourceVersions,
      will_queue: queuedIds.size + newEvents,
    },
    hard_conflicts: hardConflicts.slice(0, 30),
    policy: [
      "identical source/event records are deduplicated by immutable identity",
      "new content at the same origin remains a separate revision",
      "compiled pages are snapshots and never overwrite the receiving Wiki",
      "imported evidence enters the normal compiler queue",
    ],
  };
  return {...preview,preview_id:sha256(stableJson({preview,retainedVersions,scope:store.path}))};
}

export async function applyPackage(
  config: BusinessWikiConfig,
  store: Store,
  knowledgePackage: KnowledgePackage,
  expectedSha256?: string,
  expectedPreview?: string,
): Promise<Record<string, unknown>> {
  if(store.readOnly) throw new Error("import requires a writable Store");
  return new ExclusiveLease(join(config._brain_home,"state","worker.lock"),"Business Wiki Worker").run(async()=>
    applyUnderLease(config,store,knowledgePackage,expectedSha256,expectedPreview));
}

async function applyUnderLease(config:BusinessWikiConfig,store:Store,knowledgePackage:KnowledgePackage,
    expectedSha256?:string,expectedPreview?:string) {
  if (expectedSha256 && knowledgePackage.sha256 !== expectedSha256) throw new Error("knowledge package changed after preview");
  const preview = previewPackage(store, knowledgePackage);
  if(expectedPreview && preview.preview_id!==expectedPreview) throw new Error("目标知识库或冲突清单已变化，请重新预览。");
  if (!preview.safe_to_apply) throw new Error("knowledge package has immutable ID conflicts");
  let insertedSources = 0;
  let provenanceUpdated = 0;
  let insertedObservations = 0;
  let insertedEvents = 0;
  for (const source of knowledgePackage.sources) {
    const id = text(source.source_id);
    const database = store.connect();
    let exists = false;
    try {
      exists = Boolean(database.prepare("SELECT 1 FROM sources WHERE id=?").get(id));
    } finally {
      database.close();
    }
    const metadata = { ...(source.metadata as Record<string, unknown> ?? {}) };
    delete metadata.visual_assets;
    if (!exists) {
      const receipt = await storeBytes(config, store, knowledgePackage.blobs.get(text(source.blob))!, {
        filename: text(source.filename),
        originalUri: text(source.original_uri),
        kind: text(source.kind),
        title: text(source.title),
        metadata,
        createdAt: text(source.created_at) || utcNow(),
        observeLocal: false,
        extractedText: text(source.extracted_text),
        mediaType: text(source.media_type),
      });
      if (receipt.source_id !== id) throw new Error(`portable source identity changed: ${id}`);
      insertedSources += Number(receipt.inserted);
      provenanceUpdated += Number(receipt.provenance_updated);
    }
    const database2 = store.connect();
    let stored: Row;
    try {
      stored = database2.prepare("SELECT * FROM sources WHERE id=?").get(id) as Row;
    } finally {
      database2.close();
    }
    for (const raw of Array.isArray(source.origins) ? source.origins : []) {
      const origin = raw as Record<string, unknown>;
      const result = store.enqueueSource({
        id,
        kind: text(source.kind),
        title: redactText(text(origin.title) || text(source.title)).slice(0, 300),
        original_uri: redactText(text(origin.original_uri)).slice(0, 4096),
        stored_path: text(stored.stored_path),
        media_type: text(stored.media_type),
        content_hash: text(stored.content_hash),
        extracted_text: text(stored.extracted_text),
        metadata: {
          ...(origin.metadata && typeof origin.metadata === "object" ? (origin.metadata as Record<string, unknown>) : {}),
          ...(origin.source_version ? { source_version: origin.source_version } : {}),
        },
        created_at: text(origin.observed_at) || utcNow(),
      });
      provenanceUpdated += Number(result.provenance_updated);
    }
    for (const raw of Array.isArray(source.observations) ? source.observations : []) {
      if (store.recordSourceObservation(redactValue(raw) as Record<string, unknown>)) insertedObservations += 1;
    }
  }
  for (const item of knowledgePackage.events) {
    const event: SpooledEvent = {
      id: text(item.event_id),
      capture_schema_version: Number(item.capture_schema_version ?? 2),
      event_type: text(item.event_type),
      session_id: item.session_id == null ? null : text(item.session_id),
      cwd: redactText(text(item.cwd)),
      payload: redactValue(item.payload ?? {}) as Record<string, unknown>,
      priority: Number(item.priority ?? 0),
      created_at: text(item.created_at) || utcNow(),
    };
    // Session identifiers and body secrets are deliberately redacted on
    // export. Keep the original event when its *portable* identity matches.
    const db=store.connect();
    try {
      const existing=db.prepare("SELECT * FROM events WHERE id=?").get(event.id);
      if(existing) {
        if (eventIdentity({...existing,payload:parseObject(existing.payload_json)})!==eventIdentity(item))
          throw new Error("immutable event changed during import");
        continue;
      }
    } finally {store.release(db);}
    const imported = store.importSpooledEvent(event);
    if (imported.inserted) {
      writeEventRaw(config, imported.event);
      insertedEvents += 1;
    }
  }
  const changes = insertedSources + provenanceUpdated + insertedObservations + insertedEvents;
  if (changes > 0) ensureWakeSignal(config._brain_home, `package-import ${text(knowledgePackage.manifest.package_id)}`);
  return {
    imported: true,
    package: packageReceipt(knowledgePackage.raw, knowledgePackage.manifest),
    inserted_sources: insertedSources,
    provenance_updated: provenanceUpdated,
    inserted_observations: insertedObservations,
    inserted_events: insertedEvents,
    queued: preview.plan.will_queue,
    changes,
    compiled_pages_overwritten: 0,
    preview,
  };
}

export function packageReceipt(raw: Uint8Array, manifest: Record<string, unknown>): Record<string, unknown> {
  return {
    package_id: manifest.package_id,
    package_sha256: sha256(raw),
    size_bytes: raw.byteLength,
    format_version: manifest.format_version,
    counts: manifest.counts,
  };
}

export function clipboardText(raw: Uint8Array): string {
  if (raw.byteLength > 24 * 1024 * 1024) throw new Error("knowledge package is too large for copy/paste");
  return `${CLIPBOARD_PREFIX}${Buffer.from(raw).toString("base64")}`;
}
