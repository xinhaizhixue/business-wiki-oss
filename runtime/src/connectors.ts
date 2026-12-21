import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { addPath, ingestExternalText, storeBytes } from "./ingest.js";
import { SUPPORTED_SUFFIXES } from "./media.js";
import { Store } from "./store.js";
import { redactText, sha256, stableJson, within } from "./util.js";

type JsonObject = Record<string, unknown>;

export interface ConnectorItem {
  external_id: string;
  version: string;
  title: string;
  kind: string;
  original_uri: string;
  filename?: string;
  text?: string;
  bytes_base64?: string;
  media_type?: string;
  metadata?: Record<string, unknown>;
}

export interface ConnectorRunResult extends Record<string, unknown> {
  id: string;
  type: string;
  discovered: number;
  inserted: number;
  provenance_updated: number;
  skipped: number;
  errors: Array<{ item: string; error: string }>;
}

interface ConnectorContext {
  config: BusinessWikiConfig;
  store: Store;
  definition: JsonObject;
  id: string;
}

interface Connector {
  readonly type: string;
  run(context: ConnectorContext): Promise<ConnectorRunResult>;
}

function connectorResult(id: string, type: string): ConnectorRunResult {
  return { id, type, discovered: 0, inserted: 0, provenance_updated: 0, skipped: 0, errors: [] };
}

function storedObject(store: Store, key: string): JsonObject {
  const raw = store.getState(key);
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
  } catch {
    return {};
  }
}

function checkpoint(store: Store, id: string): JsonObject {
  return storedObject(store, `connector:${id}:checkpoint`);
}

function saveCheckpoint(store: Store, id: string, value: JsonObject): void {
  store.setState(`connector:${id}:checkpoint`, stableJson(value));
}

function countReceipt(result: ConnectorRunResult, receipt: { inserted: boolean; provenance_updated: boolean }): void {
  result.inserted += Number(receipt.inserted);
  result.provenance_updated += Number(receipt.provenance_updated);
  if (!receipt.inserted && !receipt.provenance_updated) result.skipped += 1;
}

class DirectoryConnector implements Connector {
  readonly type = "directory";

  async run(context: ConnectorContext): Promise<ConnectorRunResult> {
    const result = connectorResult(context.id, this.type);
    const configured = String(context.definition.path ?? "");
    if (!configured) throw new Error(`connector ${context.id} requires path`);
    const requested = isAbsolute(configured) ? configured : resolve(context.config._workspace_root, configured);
    if (lstatSync(requested).isSymbolicLink()) throw new Error("connector directory must not be a symlink");
    const path = realpathSync(requested);
    const allowedRoot = String(context.definition.allowed_root ?? context.config._workspace_root);
    const resolvedAllowed = realpathSync(isAbsolute(allowedRoot) ? allowedRoot : resolve(context.config._workspace_root, allowedRoot));
    if (!within(path, resolvedAllowed)) throw new Error(`connector ${context.id} path escapes allowed_root`);
    const privatePath = (candidate: string) => within(candidate, context.config._brain_home)
      || /(?:^|\/)\.(?:business-wiki(?:-oss)?|git)(?:\/|$)/i.test(candidate);
    if (privatePath(path)) throw new Error("a directory connector cannot read Wiki state or Git metadata");
    const maximumFiles = Math.min(positiveLimit(context.definition.max_files, 500), 10_000);
    const maximumBytes = Math.min(positiveLimit(context.definition.max_file_bytes, 20 * 1024 * 1024), 100 * 1024 * 1024);
    const recursive = context.definition.recursive !== false;
    const previous = checkpoint(context.store, context.id);
    // Continue after a bounded batch rather than rereading the first N files
    // indefinitely. Do not mark a changed file as imported until it succeeds.
    const files: string[] = [];
    let after = String(previous["@after"] ?? "");
    let more = false;
    const walk = (directory: string): void => {
      for (const name of readdirSync(directory).sort()) {
        if (more) return;
        const child = join(directory, name);
        if (privatePath(child)) continue;
        const metadata = lstatSync(child);
        if (metadata.isSymbolicLink()) continue;
        if (metadata.isDirectory() && recursive) walk(child);
        else if (metadata.isFile() && SUPPORTED_SUFFIXES.has(extname(name).toLocaleLowerCase())) {
          if (after) {
            if (relativePath(path, child) === after) after = "";
          } else if (files.length >= maximumFiles) more = true;
          else files.push(child);
        }
      }
    };
    const metadata = lstatSync(path);
    if (metadata.isFile()) files.push(path);
    else if (metadata.isDirectory()) {
      walk(path);
      if (previous["@after"] && !files.length) { after = ""; walk(path); }
    } else throw new Error("connector path is not a regular file or directory");
    // A complete scan can discard entries belonging to removed files.
    const next: JsonObject = more || previous["@after"] ? { ...previous } : {};
    if (more) next["@after"] = relativePath(path, files.at(-1)!);
    else delete next["@after"];
    if (more) result.has_more = true;
    for (const file of files) {
      result.discovered += 1;
      const details = lstatSync(file);
      const identity = `${details.size}:${details.mtimeMs}:${details.ino}`;
      const key = relativePath(path, file);
      if (!details.isFile() || realpathSync(file) !== file) {
        result.errors.push({ item: key, error: "connector file changed during traversal" });
        continue;
      }
      if (previous[key] === identity) {
        next[key] = identity;
        result.skipped += 1;
        continue;
      }
      if (details.size > maximumBytes) {
        result.errors.push({ item: key, error: "file exceeds connector size limit" });
        continue;
      }
      try {
        const receipts = await addPath(context.config, context.store, file, {
          kind: String(context.definition.kind ?? "document"),
        });
        for (const receipt of receipts) countReceipt(result, receipt);
        next[key] = identity;
      } catch (error) {
        result.errors.push({ item: key, error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
      }
    }
    saveCheckpoint(context.store, context.id, next);
    return result;
  }
}

function relativePath(root: string, file: string): string {
  if (lstatSync(root).isFile()) return basename(file);
  return file.slice(root.length).replace(/^[/\\]+/, "").split("\\").join("/");
}

async function ingestItem(context: ConnectorContext, item: ConnectorItem): Promise<{ inserted: boolean; provenance_updated: boolean }> {
  const metadata = {
    ...(item.metadata ?? {}),
    source_version: item.version,
    ingest_mode: `connector:${context.id}`,
    connector_id: context.id,
    external_id: item.external_id,
  };
  if (typeof item.text === "string") {
    return ingestExternalText(context.config, context.store, item.text, {
      title: item.title,
      kind: item.kind,
      originalUri: item.original_uri,
      metadata,
    });
  }
  if (typeof item.bytes_base64 === "string") {
    const bytes = Buffer.from(item.bytes_base64, "base64");
    return storeBytes(context.config, context.store, bytes, {
      filename: item.filename || `${item.external_id}.bin`,
      originalUri: item.original_uri,
      kind: item.kind,
      title: item.title,
      metadata,
      ...(item.media_type ? { mediaType: item.media_type } : {}),
      observeLocal: false,
    });
  }
  throw new Error("connector item requires text or bytes_base64");
}

function normalizeItem(value: unknown): ConnectorItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("connector item must be an object");
  const raw = value as JsonObject;
  const item: ConnectorItem = {
    external_id: String(raw.external_id ?? raw.id ?? "").slice(0, 500),
    version: String(raw.version ?? raw.updated_at ?? "unknown").slice(0, 300),
    title: redactText(String(raw.title ?? "Connector item")).slice(0, 300),
    kind: String(raw.kind ?? "document").slice(0, 80),
    original_uri: redactText(String(raw.original_uri ?? raw.url ?? "")).slice(0, 4096),
    ...(typeof raw.filename === "string" ? { filename: raw.filename } : {}),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    ...(typeof raw.bytes_base64 === "string" ? { bytes_base64: raw.bytes_base64 } : {}),
    ...(typeof raw.media_type === "string" ? { media_type: raw.media_type } : {}),
    ...(raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata) ? { metadata: raw.metadata as JsonObject } : {}),
  };
  if (!item.external_id || !item.original_uri) throw new Error("connector item requires external_id and original_uri");
  if ((item.text?.length ?? 0) > 2_000_000) throw new Error("connector text exceeds 2 MB limit");
  if ((item.bytes_base64?.length ?? 0) > 140_000_000) throw new Error("connector binary exceeds encoded size limit");
  return item;
}

function positiveLimit(value: unknown, fallback: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("connector limit must be a positive integer");
  return n;
}

async function feedText(response: Response, maximum: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("http-feed returned an empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maximum) { await reader.cancel(); throw new Error("http-feed response exceeds limit"); }
      chunks.push(part.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally { reader.releaseLock(); }
}

class HttpFeedConnector implements Connector {
  readonly type = "http-feed";

  async run(context: ConnectorContext): Promise<ConnectorRunResult> {
    const result = connectorResult(context.id, this.type);
    const url = new URL(String(context.definition.url ?? ""));
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
      throw new Error("http-feed connector requires HTTPS except for loopback tests");
    }
    const headers: Record<string, string> = { accept: "application/json" };
    const authEnv = String(context.definition.authorization_env ?? "");
    if (authEnv) {
      const token = process.env[authEnv];
      if (!token) throw new Error(`missing connector authorization environment ${authEnv}`);
      headers.authorization = token;
    }
    const prior = checkpoint(context.store, context.id);
    const source = sha256(url.toString());
    if (prior.source === source && prior.etag) headers["if-none-match"] = String(prior.etag);
    const timeout = positiveLimit(context.definition.timeout_seconds, 60) * 1000;
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeout), redirect: "error" });
    if (response.status === 304 && headers["if-none-match"]) return { ...result, skipped: 1, unchanged: true };
    if (!response.ok) throw new Error(`http-feed returned HTTP ${response.status}`);
    const body = await feedText(response, positiveLimit(context.definition.max_response_bytes, 16 * 1024 * 1024));
    const payload: unknown = JSON.parse(body);
    const values = Array.isArray(payload) ? payload : (payload as JsonObject)?.items;
    if (!Array.isArray(values)) throw new Error("http-feed requires an array or an items array");
    const hash = sha256(body);
    const start = prior.source === source && prior.response_hash === hash ? Number(prior.next_index ?? 0) : 0;
    if (!Number.isSafeInteger(start) || start < 0 || start > values.length) throw new Error("invalid feed checkpoint");
    const end = Math.min(values.length, start + positiveLimit(context.definition.max_items, 500));
    for (let index = start; index < end; index++) {
      result.discovered += 1;
      try {
        countReceipt(result, await ingestItem(context, normalizeItem(values[index])));
      } catch (error) {
        result.errors.push({ item: String(index), error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
      }
    }
    if (result.errors.length) return result;
    // A partial response must be fetched again. The hash pins the offset to
    // identical bytes, and ETag revalidation starts only after full ingestion.
    const more = end < values.length;
    if (more) result.has_more = true;
    saveCheckpoint(context.store, context.id, {
      source, etag: more ? "" : response.headers.get("etag") ?? "",
      fetched_at: new Date().toISOString(), item_count: values.length, response_hash: hash,
      ...(more ? { next_index: end } : {}),
    });
    return result;
  }
}

async function processOutput(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes: number },
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, args, { cwd: options.cwd, env: options.env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let size = 0;
    let settled = false;
    const reject = (error: Error): void => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(error);
    };
    const append = (target: Buffer[], value: Buffer): void => {
      size += value.length;
      if (size > options.maxBytes) reject(new Error("connector process output exceeded limit"));
      else target.push(value);
    };
    child.stdout.on("data", (value: Buffer) => append(output, value));
    child.stderr.on("data", (value: Buffer) => append(errors, value));
    child.on("error", reject);
    const timer = setTimeout(() => reject(new Error("connector process timed out")), options.timeoutMs);
    child.on("close", (status) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (status !== 0) {
        let detail = Buffer.concat(errors).toString("utf8");
        for (const [name, value] of Object.entries(options.env)) {
          if (name !== "PATH" && value && value.length >= 4) detail = detail.replaceAll(value, "[redacted]");
        }
        rejectPromise(new Error(`connector process exited ${String(status)}: ${redactText(detail).slice(-1000)}`));
      } else resolvePromise(Buffer.concat(output).toString("utf8"));
    });
  });
}

class ProcessConnector implements Connector {
  readonly type = "process-v1";

  async run(context: ConnectorContext): Promise<ConnectorRunResult> {
    const result = connectorResult(context.id, this.type);
    const requested = String(context.definition.executable ?? "");
    if (!requested || lstatSync(requested).isSymbolicLink()) throw new Error("connector executable must be a regular file");
    const executable = realpathSync(requested);
    const metadata = lstatSync(executable);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("connector executable must be a regular file");
    if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error("connector executable must be owned by the current user");
    if ((metadata.mode & 0o022) !== 0) throw new Error("connector executable must not be group/world writable");
    const expectedHash = String(context.definition.sha256 ?? "");
    const actualHash = createHash("sha256").update(readFileSync(executable)).digest("hex");
    if (!/^[0-9a-f]{64}$/.test(expectedHash) || expectedHash !== actualHash) throw new Error("connector executable hash is not pinned or does not match");
    const allowedEnvironment = Array.isArray(context.definition.environment) ? context.definition.environment.map(String) : [];
    const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    for (const key of allowedEnvironment) {
      if (/^BUSINESS_WIKI_(?!OSS_)/.test(key)) continue;
      if (process.env[key] !== undefined) environment[key] = process.env[key];
    }
    // These are subprocess protocol fields, never configuration read from a
    // different installation. Protect them even if the allowlist contains one.
    const previous = stableJson(checkpoint(context.store, context.id));
    Object.assign(environment, {
      BUSINESS_WIKI_OSS_BRAIN_INTERNAL: "1",
      BUSINESS_WIKI_OSS_CONNECTOR_ID: context.id,
      BUSINESS_WIKI_OSS_CONNECTOR_CHECKPOINT: previous,
      BUSINESS_WIKI_CONNECTOR_ID: context.id,
      BUSINESS_WIKI_CONNECTOR_CHECKPOINT: previous,
    });
    const output = await processOutput(executable, Array.isArray(context.definition.args) ? context.definition.args.map(String) : [], {
      cwd: context.config._workspace_root,
      env: environment,
      timeoutMs: positiveLimit(context.definition.timeout_seconds, 120) * 1000,
      maxBytes: Math.min(positiveLimit(context.definition.max_output_bytes, 16 * 1024 * 1024), 64 * 1024 * 1024),
    });
    const lines = output.split(/\r?\n/).filter((line) => line.trim());
    const maximum = positiveLimit(context.definition.max_items, 500);
    // A plugin only sees the last fully accepted checkpoint. Resume an exact
    // replay inside the runtime, without persisting its potentially private output.
    const pageKey = `connector:${context.id}:process-page`;
    const page = storedObject(context.store, pageKey);
    const hash = sha256(output);
    const source = sha256(stableJson([actualHash, hash, previous]));
    const start = page.source === source ? Number(page.next_index ?? 0) : 0;
    if (!Number.isSafeInteger(start) || start < 0 || start > lines.length) throw new Error("invalid process checkpoint");
    const end = Math.min(lines.length, start + maximum);
    for (let index = start; index < end; index++) {
      result.discovered += 1;
      try {
        countReceipt(result, await ingestItem(context, normalizeItem(JSON.parse(lines[index]!))));
      } catch (error) {
        result.errors.push({ item: String(index), error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
      }
    }
    if (result.errors.length) return result;
    if (end < lines.length) {
      result.has_more = true;
      context.store.setState(pageKey, stableJson({ source, next_index: end }));
      return result;
    }
    saveCheckpoint(context.store, context.id, { completed_at: new Date().toISOString(), output_hash: hash, item_count: lines.length });
    if (page.source) context.store.setState(pageKey, "{}");
    return result;
  }
}

const REGISTRY = new Map<string, Connector>([
  ["directory", new DirectoryConnector()],
  ["http-feed", new HttpFeedConnector()],
  ["process-v1", new ProcessConnector()],
]);

export function connectorDefinitions(config: BusinessWikiConfig): JsonObject[] {
  const connectors = config.connectors && typeof config.connectors === "object" && !Array.isArray(config.connectors)
    ? (config.connectors as JsonObject)
    : {};
  return Array.isArray(connectors.plugins)
    ? connectors.plugins.filter((item): item is JsonObject => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    : [];
}

export async function runConnector(config: BusinessWikiConfig, store: Store, id: string): Promise<ConnectorRunResult> {
  const definition = connectorDefinitions(config).find((item) => String(item.id ?? "") === id);
  if (!definition) throw new Error(`unknown connector: ${id}`);
  const type = String(definition.type ?? "");
  const implementation = REGISTRY.get(type);
  if (!implementation) throw new Error(`unsupported connector type: ${type}`);
  return implementation.run({ config, store, definition, id });
}

export async function runAllConnectors(config: BusinessWikiConfig, store: Store): Promise<ConnectorRunResult[]> {
  const results: ConnectorRunResult[] = [];
  for (const definition of connectorDefinitions(config)) {
    const id = String(definition.id ?? "");
    if (!id || definition.enabled === false) continue;
    try {
      results.push(await runConnector(config, store, id));
    } catch (error) {
      results.push({
        ...connectorResult(id, String(definition.type ?? "unknown")),
        errors: [{ item: id, error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) }],
      });
    }
  }
  return results;
}

export function connectorCatalog(config: BusinessWikiConfig): Array<Record<string, unknown>> {
  return connectorDefinitions(config).map((definition) => ({
    id: String(definition.id ?? ""),
    type: String(definition.type ?? ""),
    enabled: definition.enabled !== false,
    supported: REGISTRY.has(String(definition.type ?? "")),
    checkpointed: true,
  }));
}
