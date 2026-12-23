import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { pathContains } from "./config.js";
import { directCorrection, priorHookId } from "./capture-identity.js";
import { Store } from "./store.js";
import { atomicWrite, sha256, stableJson } from "./util.js";
import { remember } from "./sources.js";
import { redactEvidence } from "./storage-policy.js";
import { redactText } from "./util.js";

const EVENT_FILE = /^evt-[0-9a-f]{24}\.json$/;
// Pre-v2 Stop priority is part of the historical capture format.
const LEGACY_CORRECTION_MARKERS = ["不对", "错了", "纠正", "应该是", "不是这样", "remember this", "correction", "that's wrong"];
const REMEMBER_EVENT = "BusinessWikiRemember";
const MAX_REMEMBER_BYTES = 2_000_000;

function rememberedPayload(event: SpooledEvent): { content: string; title: string; kind: string; allow_plaintext: boolean } {
  const value = event.payload;
  if (Object.keys(value).some(key => !["content", "title", "kind", "allow_plaintext"].includes(key))
    || typeof value.content !== "string" || !value.content.trim()
    || Buffer.byteLength(value.content) > MAX_REMEMBER_BYTES
    || typeof value.title !== "string" || !value.title.trim() || value.title.length > 300
    || typeof value.kind !== "string" || !value.kind.trim() || value.kind.length > 100
    || typeof value.allow_plaintext !== "boolean") throw new Error("invalid queued remember payload");
  return value as ReturnType<typeof rememberedPayload>;
}

/** A sandbox needs only this directory writable; the database and raw evidence stay read-only. */
export function queueRemember(config: BusinessWikiConfig, content: string, title: string, kind = "operation-record", options: { allowPlaintext?: boolean } = {}): Record<string, unknown> {
  const safeContent = options.allowPlaintext === true ? content : redactEvidence(content);
  const payload = { content: safeContent, title: redactText(title).trim().slice(0, 300) || "note", kind, allow_plaintext: options.allowPlaintext === true };
  const material = { capture_schema_version: 2, event_type: REMEMBER_EVENT, session_id: null, cwd: config._workspace_root, payload };
  const id = `evt-${sha256(stableJson(material)).slice(0, 24)}`;
  const event: SpooledEvent = { id, ...material, priority: 10, created_at: new Date().toISOString() };
  rememberedPayload(event);
  const directory = secureDirectory(config);
  const destination = join(directory, `${id}.json`);
  const temporary = join(directory, `.${id}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const descriptor = openSync(temporary, "wx", 0o600);
  try { writeFileSync(descriptor, `${stableJson(event)}\n`); fsyncSync(descriptor); } finally { closeSync(descriptor); }
  try { linkSync(temporary, destination); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = openSync(destination, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (fstatSync(existing).size > MAX_REMEMBER_BYTES * 6 + 16 * 1024) throw new Error("spool record exceeds size limit");
      validate(config, destination, JSON.parse(readFileSync(existing, "utf8")));
    } finally { closeSync(existing); }
  } finally { unlinkSync(temporary); }
  const contentHash = sha256(safeContent);
  return { source_id: `src-${contentHash.slice(0, 24)}`, content_hash: contentHash, queue_event_id: id, queued_for_ingestion: true, final_insertion_pending: true };
}

export interface SpooledEvent {
  id: string;
  capture_schema_version?: number;
  event_type: string;
  session_id?: string | null;
  cwd: string;
  payload: Record<string, unknown>;
  priority: number;
  created_at: string;
}

function secureDirectory(config: BusinessWikiConfig): string {
  const state = join(config._brain_home, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const stateMetadata = lstatSync(state);
  if (!stateMetadata.isDirectory() || stateMetadata.isSymbolicLink()) throw new Error(`unsafe Business Wiki state directory: ${state}`);
  const path = join(state, "event-spool");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`unsafe event spool directory: ${path}`);
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error(`event spool is not owned by this user: ${path}`);
  return path;
}

function expectedPriority(event: SpooledEvent): number {
  if (event.event_type === REMEMBER_EVENT) return 10;
  if (event.event_type === "SessionEnd") return 10;
  if (event.event_type === "Stop") {
    if (event.capture_schema_version === undefined) {
      const serialized = stableJson(event.payload).toLocaleLowerCase();
      return LEGACY_CORRECTION_MARKERS.some((marker) => serialized.includes(marker)) ? 10 : 3;
    }
    return event.payload._business_wiki_pending_correction === true ? 10 : 3;
  }
  return 1;
}

function validate(config: BusinessWikiConfig, path: string, value: unknown): { event: SpooledEvent; alternateId?: string } {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) {
    throw new Error(`unsafe spool file permissions: ${path}`);
  }
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error(`spool file is not owned by this user: ${path}`);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("spool record is not an object");
  const event = value as unknown as SpooledEvent;
  if (
    typeof event.id !== "string" ||
    typeof event.event_type !== "string" ||
    typeof event.cwd !== "string" ||
    !event.payload ||
    typeof event.payload !== "object" ||
    Array.isArray(event.payload) ||
    !Number.isInteger(event.priority) ||
    typeof event.created_at !== "string"
  ) {
    throw new Error("spool record has invalid fields");
  }
  if (event.session_id !== undefined && event.session_id !== null && typeof event.session_id !== "string") {
    throw new Error("spool record has invalid session_id");
  }
  if (event.capture_schema_version !== undefined && event.capture_schema_version !== 2) {
    throw new Error("unsupported spool capture schema");
  }
  const material: Record<string, unknown> = {
    event_type: event.event_type,
    session_id: event.session_id ?? null,
    cwd: event.cwd,
    payload: event.payload,
  };
  if (event.capture_schema_version !== undefined) material.capture_schema_version = event.capture_schema_version;
  const expectedId = `evt-${sha256(stableJson(material)).slice(0, 24)}`;
  const prior = priorHookId(material);
  const legacy = prior !== undefined && event.id === prior && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/.test(event.created_at);
  if ((event.id !== expectedId && !legacy) || path.split("/").at(-1) !== `${event.id}.json`) {
    throw new Error("spool event identity mismatch");
  }
  const capture = config.capture as { enabled_events?: unknown } | undefined;
  if (event.event_type === REMEMBER_EVENT) rememberedPayload(event);
  else if (!Array.isArray(capture?.enabled_events) || !capture.enabled_events.map(String).includes(event.event_type)) {
    throw new Error("disabled spool event type");
  }
  if (event.priority !== expectedPriority(event)) throw new Error("spool event priority mismatch");
  if (!Number.isFinite(Date.parse(event.created_at)) || !/^\d{4}-\d{2}/.test(event.created_at)) throw new Error("invalid spool creation time");
  if (!pathContains(config._workspace_root, resolve(event.cwd))) throw new Error("spool cwd is outside workspace");
  const alternateId = event.id === expectedId ? prior : expectedId;
  return alternateId && alternateId !== event.id ? { event, alternateId } : { event };
}

export function pendingSpoolCount(config: BusinessWikiConfig): number {
  return readdirSync(secureDirectory(config)).filter((name) => EVENT_FILE.test(name)).length;
}

export function writeEventRaw(config: BusinessWikiConfig, event: SpooledEvent): string {
  const directory = join(config._brain_home, "raw", "events", event.created_at.slice(0, 7));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${event.id}.json`);
  if (!existsSync(path)) atomicWrite(path, `${stableJson(event)}\n`, 0o400);
  return path;
}

export function importEventSpool(config: BusinessWikiConfig, store: Store): Record<string, unknown> {
  const directory = secureDirectory(config);
  const result: {
    found: number;
    inserted: number;
    replayed: number;
    removed: number;
    errors: Array<{ file: string; error: string }>;
    remembered: Array<Record<string, unknown>>;
    remaining?: number;
  } = { found: 0, inserted: 0, replayed: 0, removed: 0, errors: [], remembered: [] };
  const capture = config.capture as { max_event_bytes?: unknown } | undefined;
  const maximum = Number(capture?.max_event_bytes ?? 524_288) * 6 + 16 * 1024;
  for (const name of readdirSync(directory).sort()) {
    if (!EVENT_FILE.test(name)) continue;
    result.found += 1;
    const path = join(directory, name);
    try {
      const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let data: Buffer;
      try {
        if (fstatSync(descriptor).size > Math.max(maximum, MAX_REMEMBER_BYTES * 6 + 16 * 1024)) throw new Error("spool record exceeds size limit");
        data = readFileSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      if (data.length > Math.max(maximum, MAX_REMEMBER_BYTES * 6 + 16 * 1024)) throw new Error("spool record exceeds size limit");
      const { event, alternateId } = validate(config, path, JSON.parse(data.toString("utf8")));
      if (event.event_type !== REMEMBER_EVENT && data.length > maximum) throw new Error("spool record exceeds size limit");
      if (event.event_type === REMEMBER_EVENT) {
        const payload = rememberedPayload(event);
        const receipt = remember(config, store, payload.content, payload.title, payload.kind, { allowPlaintext: payload.allow_plaintext });
        result.remembered.push({ ...receipt, queue_event_id: event.id });
        if (receipt.inserted) result.inserted += 1; else result.replayed += 1;
        unlinkSync(path);
        result.removed += 1;
        continue;
      }
      const imported = store.importSpooledEvent(event, {
        localCorrection: directCorrection(event.event_type, event.payload),
        ...(alternateId ? { alternateId } : {}),
      });
      writeEventRaw(config, imported.event);
      unlinkSync(path);
      result.removed += 1;
      if (imported.inserted) result.inserted += 1;
      else result.replayed += 1;
    } catch (error) {
      result.errors.push({ file: name, error: `${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000) });
    }
  }
  result.remaining = pendingSpoolCount(config);
  return result;
}
