import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import {
  closeSync, existsSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import {
  applyPackage,
  buildPackage,
  MAX_PACKAGE_BYTES,
  packageReceipt,
  previewPackage,
  readPackage,
  type KnowledgePackage,
} from "./exchange.js";
import { Store } from "./store.js";
import { redactText, sha256, stableJson, utcNow } from "./util.js";

type JsonObject = Record<string, unknown>;

interface EnvelopeHeader {
  format: "business-wiki-federation-envelope";
  format_version: 1;
  team_id: string;
  package_id: string;
  package_sha256: string;
  publisher_key_id: string;
  created_at: string;
  sequence: number;
  scopes: string[];
  audience: { members: string[]; roles: string[] };
}

interface FederationEnvelope {
  header: EnvelopeHeader;
  encryption: {
    algorithm: "AES-256-GCM";
    nonce: string;
    tag: string;
    ciphertext: string;
  };
  signature: {
    algorithm: "Ed25519";
    key_id: string;
    value: string;
  };
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function federationConfig(config: BusinessWikiConfig): JsonObject {
  return object(config.federation);
}

function secureFile(path: string, privateMaterial: boolean): Buffer {
  const resolved = realpath(path);
  const metadata = lstatSync(resolved);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`unsafe federation key file: ${resolved}`);
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error(`federation key is not owned by this user: ${resolved}`);
  if (privateMaterial && (metadata.mode & 0o077) !== 0) throw new Error(`private federation key permissions must be 0600 or stricter: ${resolved}`);
  return readFileSync(resolved);
}

function realpath(path: string): string {
  return resolve(path);
}

function keyId(publicKey: ReturnType<typeof createPublicKey>): string {
  const der = publicKey.export({ type: "spki", format: "der" });
  return `ed25519-${sha256(der).slice(0, 24)}`;
}

function signingMaterial(config: BusinessWikiConfig): { privateKey: ReturnType<typeof createPrivateKey>; keyId: string } {
  const settings = federationConfig(config);
  const configured = String(settings.signing_private_key ?? "");
  if (!configured) throw new Error("federation.signing_private_key is required");
  const path = isAbsolute(configured) ? configured : resolve(config._workspace_root, configured);
  const privateKey = createPrivateKey(secureFile(path, true));
  const publicKey = createPublicKey(privateKey);
  return { privateKey, keyId: keyId(publicKey) };
}

function encryptionKey(config: BusinessWikiConfig): Buffer {
  const name = String(federationConfig(config).encryption_key_env ?? "BUSINESS_WIKI_OSS_FEDERATION_KEY");
  const raw = process.env[name];
  if (!raw) throw new Error(`missing federation encryption key environment: ${name}`);
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("federation encryption key must decode to exactly 32 bytes");
  return key;
}

function signingPayload(envelope: Omit<FederationEnvelope, "signature">): Buffer {
  return Buffer.from(stableJson(envelope), "utf8");
}

function nextSequence(store: Store, teamId: string): number {
  if (store.readOnly) throw new Error("publishing requires a writable Store");
  const key = `federation:${teamId}:publish-sequence`;
  // Concurrent publishes must never allocate the same signed sequence.
  const db = store.connect();
  try {
    db.exec("BEGIN IMMEDIATE");
    const current = Number(db.prepare("SELECT value FROM state WHERE key=?").get(key)?.value ?? 0);
    if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER)
      throw new Error("invalid federation sequence");
    db.prepare(`INSERT INTO state(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(key, String(current + 1), utcNow());
    db.exec("COMMIT");
    return current + 1;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally { store.release(db); }
}

/** Shared directories are user-owned. Publish a complete file without changing
 * its parent's mode, following an existing link or overwriting another writer. */
function writeNew(path: string, value: Uint8Array | string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.publish-${randomBytes(16).toString("hex")}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
    fchmodSync(fd, mode);
    linkSync(temporary, path);
  } finally {
    try { closeSync(fd); } finally { rmSync(temporary, { force: true }); }
  }
}

function audienceEntries(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v.trim() || v !== v.trim())) {
    throw new Error("federation audience requires non-empty member or role names");
  }
  return [...new Set<string>(value)].sort();
}

function audience(settings: JsonObject, options: { members?: string[]; roles?: string[] }): EnvelopeHeader["audience"] {
  const explicit = options.members !== undefined || options.roles !== undefined;
  const configured = settings.default_members !== undefined || settings.default_roles !== undefined;
  const members = audienceEntries(explicit ? options.members : settings.default_members);
  const roles = audienceEntries(explicit ? options.roles : configured ? settings.default_roles : ["member"]);
  if (!members.length && !roles.length) throw new Error("federation audience is empty");
  return { members, roles };
}

export function generateFederationKeys(privatePath: string, publicPath: string): Record<string, unknown> {
  if (resolve(privatePath) === resolve(publicPath) ||
      [privatePath, publicPath].some(path => lstatSync(path, { throwIfNoEntry: false }))) {
    throw new Error("refusing to overwrite existing federation keys");
  }
  const pair = generateKeyPairSync("ed25519");
  const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = pair.publicKey.export({ type: "spki", format: "pem" });
  writeNew(privatePath, privatePem, 0o600);
  writeNew(publicPath, publicPem, 0o644);
  return { private_key: privatePath, public_key: publicPath, key_id: keyId(pair.publicKey) };
}

export async function createEnvelope(
  config: BusinessWikiConfig,
  store: Store,
  options: { scopes?: Set<string>; includeEvents?: boolean; members?: string[]; roles?: string[] } = {},
): Promise<{ envelope: FederationEnvelope; raw: Uint8Array; package: Record<string, unknown> }> {
  const settings = federationConfig(config);
  const teamId = String(settings.team_id ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(teamId)) throw new Error("federation.team_id is missing or invalid");
  const scopes = options.scopes ?? new Set(["workspace"]);
  const recipients = audience(settings, options);
  const packageRaw = await buildPackage(config, store, { scopes, includeEvents: options.includeEvents ?? false });
  const knowledgePackage = await readPackage(packageRaw);
  const signing = signingMaterial(config);
  const header: EnvelopeHeader = {
    format: "business-wiki-federation-envelope",
    format_version: 1,
    team_id: teamId,
    package_id: String(knowledgePackage.manifest.package_id),
    package_sha256: knowledgePackage.sha256,
    publisher_key_id: signing.keyId,
    created_at: utcNow(),
    sequence: nextSequence(store, teamId),
    scopes: [...scopes].sort(),
    audience: recipients,
  };
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(config), nonce);
  cipher.setAAD(Buffer.from(stableJson(header), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(packageRaw), cipher.final()]);
  const unsigned = {
    header,
    encryption: {
      algorithm: "AES-256-GCM" as const,
      nonce: nonce.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    },
  };
  const envelope: FederationEnvelope = {
    ...unsigned,
    signature: {
      algorithm: "Ed25519",
      key_id: signing.keyId,
      value: sign(null, signingPayload(unsigned), signing.privateKey).toString("base64"),
    },
  };
  const raw = Buffer.from(`${JSON.stringify(envelope)}\n`, "utf8");
  return { envelope, raw, package: packageReceipt(packageRaw, knowledgePackage.manifest) };
}

function trustedKey(config: BusinessWikiConfig, id: string): ReturnType<typeof createPublicKey> {
  const trusted = Array.isArray(federationConfig(config).trusted_publishers)
    ? (federationConfig(config).trusted_publishers as unknown[])
    : [];
  const entry = trusted.map(object).find((value) => value.key_id === id);
  if (!entry) throw new Error(`untrusted federation publisher: ${id}`);
  const configured = String(entry.public_key ?? "");
  if (!configured) throw new Error(`trusted publisher ${id} has no public key`);
  const path = isAbsolute(configured) ? configured : resolve(config._workspace_root, configured);
  const publicKey = createPublicKey(secureFile(path, false));
  if (keyId(publicKey) !== id) throw new Error(`trusted publisher key ID mismatch: ${id}`);
  return publicKey;
}

function authorized(config: BusinessWikiConfig, header: EnvelopeHeader): boolean {
  const settings = federationConfig(config);
  const member = String(settings.member_id ?? "");
  const roles = new Set(audienceEntries(settings.member_roles === undefined ? ["member"] : settings.member_roles));
  const allowedMembers = audienceEntries(header.audience.members);
  const allowedRoles = audienceEntries(header.audience.roles);
  return (Boolean(member) && allowedMembers.includes(member)) || allowedRoles.some((role) => roles.has(role));
}

export async function openEnvelope(config: BusinessWikiConfig, raw: Uint8Array): Promise<KnowledgePackage> {
  return (await verifiedEnvelope(config, raw)).knowledgePackage;
}

async function verifiedEnvelope(config: BusinessWikiConfig, raw: Uint8Array) {
  if (raw.byteLength > MAX_PACKAGE_BYTES * 2) throw new Error("federation envelope exceeds safe limit");
  const parsed: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("federation envelope is invalid");
  const envelope = parsed as unknown as FederationEnvelope;
  const header = envelope.header;
  if (
    header?.format !== "business-wiki-federation-envelope" ||
    header.format_version !== 1 ||
    !Number.isSafeInteger(header.sequence) || header.sequence < 1 ||
    !Array.isArray(header.audience?.members) || !Array.isArray(header.audience?.roles) ||
    envelope.encryption?.algorithm !== "AES-256-GCM" ||
    envelope.signature?.algorithm !== "Ed25519" ||
    envelope.signature.key_id !== header.publisher_key_id
  ) {
    throw new Error("unsupported federation envelope format");
  }
  const teamId = String(federationConfig(config).team_id ?? "");
  if (header.team_id !== teamId) throw new Error("federation envelope belongs to a different team");
  if (!authorized(config, header)) throw new Error("federation ACL does not grant this member access");
  const unsigned = { header, encryption: envelope.encryption };
  if (!verify(null, signingPayload(unsigned), trustedKey(config, header.publisher_key_id), Buffer.from(envelope.signature.value, "base64"))) {
    throw new Error("federation signature verification failed");
  }
  const nonce = Buffer.from(envelope.encryption.nonce, "base64");
  const tag = Buffer.from(envelope.encryption.tag, "base64");
  if (nonce.length !== 12 || tag.length !== 16) throw new Error("federation encryption metadata is invalid");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(config), nonce);
  decipher.setAAD(Buffer.from(stableJson(header), "utf8"));
  decipher.setAuthTag(tag);
  const packageRaw = Buffer.concat([decipher.update(Buffer.from(envelope.encryption.ciphertext, "base64")), decipher.final()]);
  if (sha256(packageRaw) !== header.package_sha256) throw new Error("federation package checksum failed");
  const knowledgePackage = await readPackage(packageRaw);
  if (knowledgePackage.manifest.package_id !== header.package_id) throw new Error("federation package identity failed");
  return { knowledgePackage, header };
}

function sharedDirectory(path: string, create: boolean): string {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("refusing symlinked federation directory");
  if (create) mkdirSync(path, { recursive: true, mode: 0o750 });
  const resolved = resolve(path);
  if (!existsSync(resolved) || !lstatSync(resolved).isDirectory()) throw new Error("federation target must be a directory");
  return resolved;
}

function readTransfer(path: string, maximum: number): Buffer {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.size > maximum) throw new Error("unsafe or oversized federation package");
  return readFileSync(path);
}

export async function publishPlainDirectory(
  config: BusinessWikiConfig,
  store: Store,
  directory: string,
  options: { scopes?: Set<string>; includeEvents?: boolean; groupReadable?: boolean } = {},
): Promise<Record<string, unknown>> {
  const target = sharedDirectory(directory, true);
  const raw = await buildPackage(config, store, {
    scopes: options.scopes ?? new Set(["workspace"]),
    includeEvents: options.includeEvents ?? false,
  });
  const knowledgePackage = await readPackage(raw);
  const workspace = String(config.workspace?.id ?? config.workspace?.name ?? "workspace").replace(/[^A-Za-z0-9._-]+/g, "-");
  const destination = join(target, `${workspace}-${String(knowledgePackage.manifest.created_at).slice(0, 10)}-${String(knowledgePackage.manifest.package_id)}.bwk`);
  if (existsSync(destination)) throw new Error("federation package already exists");
  writeNew(destination, raw, options.groupReadable ? 0o640 : 0o600);
  return {
    published: true,
    secure_envelope: false,
    path: destination,
    scopes: [...(options.scopes ?? new Set(["workspace"]))].sort(),
    events_included: options.includeEvents ?? false,
    ...packageReceipt(raw, knowledgePackage.manifest),
  };
}

export async function pullPlainDirectory(
  config: BusinessWikiConfig,
  store: Store,
  directory: string,
  apply = false,
): Promise<Record<string, unknown>> {
  const source = sharedDirectory(directory, false);
  const packages: Array<Record<string, unknown>> = [];
  let safe = true;
  let willQueue = 0;
  for (const name of readdirSync(source).filter((item) => item.endsWith(".bwk")).sort()) {
    const path = join(source, name);
    try {
      const raw = readTransfer(path, MAX_PACKAGE_BYTES);
      const knowledgePackage = await readPackage(raw);
      const preview = previewPackage(store, knowledgePackage);
      safe &&= Boolean(preview.safe_to_apply);
      willQueue += Number((preview.plan as Record<string, unknown>)?.will_queue ?? 0);
      let application: Record<string, unknown> | null = null;
      if (apply) application = await applyPackage(config, store, knowledgePackage, knowledgePackage.sha256);
      packages.push({ path, sha256: knowledgePackage.sha256, preview, ...(application ? { application } : {}) });
    } catch (error) {
      safe = false;
      packages.push({ path, safe_to_apply: false, error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
      if (apply) break;
    }
  }
  return {
    preview_only: !apply,
    secure_envelope: false,
    directory: source,
    package_count: packages.length,
    safe_to_apply: safe,
    will_queue: willQueue,
    packages,
  };
}

export async function publishDirectory(
  config: BusinessWikiConfig,
  store: Store,
  directory: string,
  options: { scopes?: Set<string>; includeEvents?: boolean; members?: string[]; roles?: string[] } = {},
): Promise<Record<string, unknown>> {
  const target = sharedDirectory(directory, true);
  const created = await createEnvelope(config, store, options);
  const name = `${created.envelope.header.team_id}-${String(created.envelope.header.sequence).padStart(12, "0")}-${created.envelope.header.package_id}.bwkf`;
  const destination = join(target, name);
  if (existsSync(destination)) throw new Error("federation envelope already exists");
  writeNew(destination, created.raw, 0o640);
  return {
    published: true,
    path: destination,
    envelope_sha256: sha256(created.raw),
    header: created.envelope.header,
    package: created.package,
  };
}

export async function pullDirectory(
  config: BusinessWikiConfig,
  store: Store,
  directory: string,
  apply = false,
): Promise<Record<string, unknown>> {
  const source = sharedDirectory(directory, false);
  const team = String(federationConfig(config).team_id ?? "");
  const cursorKey = `federation:${team}:directory:${sha256(source).slice(0, 16)}:cursor`;
  const cursor = Number(store.getState(cursorKey) ?? 0);
  const packages: Array<Record<string, unknown>> = [];
  let nextCursor = cursor;
  // Sequences belong to publishers. A second signer can arrive later with a
  // lower sequence. The numeric cursor remains a high-water mark for callers.
  const receiptsKey = cursorKey + ":received";
  const receipts = new Map<string, string>(JSON.parse(store.getState(receiptsKey) ?? "[]"));
  const received = new Set(receipts.values());
  const initialSize = receipts.size;
  let safe = true;
  for (const name of readdirSync(source).filter(item => item.endsWith(".bwkf")).sort()) {
    if (received.has(name)) continue;
    const path = join(source, name);
    const filename = /^(.+)-(\d{12,16})-(bwp-[0-9a-f]{24})\.bwkf$/.exec(name);
    const sequence = Number(filename?.[2] ?? 0);
    try {
      if (!filename || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error("invalid federation filename");
      const raw = readTransfer(path, MAX_PACKAGE_BYTES * 2);
      const { header, knowledgePackage } = await verifiedEnvelope(config, raw);
      if (header.sequence !== sequence || header.team_id !== filename[1] || header.package_id !== filename[3])
        throw new Error("signed federation identity does not match the filename");
      const identity = `${header.publisher_key_id}:${sequence}`;
      if (receipts.has(identity)) throw new Error("conflicting federation publisher sequence");
      const preview = previewPackage(store, knowledgePackage);
      safe &&= preview.safe_to_apply;
      let application: Record<string, unknown> | null = null;
      if (apply) {
        if (!preview.safe_to_apply) throw new Error("federation package has immutable ID conflicts");
        application = await applyPackage(config, store, knowledgePackage, knowledgePackage.sha256);
        receipts.set(identity, name);
        nextCursor = Math.max(nextCursor, sequence);
      }
      packages.push({ path, sequence, envelope_sha256: sha256(raw), preview, ...(application ? { application } : {}) });
    } catch (error) {
      safe = false;
      packages.push({ path, sequence, safe_to_apply: false, error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
      if (apply) break;
    }
  }
  if (apply && nextCursor > cursor) store.setState(cursorKey, String(nextCursor));
  if (apply && receipts.size > initialSize) store.setState(receiptsKey, JSON.stringify([...receipts]));
  return {
    preview_only: !apply,
    safe_to_apply: safe,
    directory: source,
    cursor,
    next_cursor: nextCursor,
    package_count: packages.length,
    packages,
  };
}

async function remoteRequest(remote: JsonObject, path: string, init: RequestInit = {}): Promise<Response> {
  const base = new URL(String(remote.url ?? ""));
  if (base.protocol !== "https:" && !(base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))) {
    throw new Error("federation remote requires HTTPS except for loopback tests");
  }
  const tokenName = String(remote.authorization_env ?? "");
  const token = tokenName ? process.env[tokenName] : "";
  if (!token) throw new Error(`missing federation remote authorization environment: ${tokenName}`);
  const url = new URL(path, base);
  return fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(120_000),
    redirect: "error",
  });
}

export async function publishRemote(
  config: BusinessWikiConfig,
  store: Store,
  remoteId: string,
  options: { scopes?: Set<string>; includeEvents?: boolean; members?: string[]; roles?: string[] } = {},
): Promise<Record<string, unknown>> {
  const remote = remoteDefinition(config, remoteId);
  const created = await createEnvelope(config, store, options);
  const response = await remoteRequest(remote, "/v1/federation/packages", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": created.envelope.header.package_id },
    body: Buffer.from(created.raw),
  });
  if (!response.ok) throw new Error(`federation remote publish failed with HTTP ${response.status}`);
  const receipt = object(await response.json());
  if (receipt.accepted !== true ||
      (receipt.package_id !== undefined && receipt.package_id !== created.envelope.header.package_id) ||
      (receipt.envelope_sha256 !== undefined && receipt.envelope_sha256 !== sha256(created.raw)))
    throw new Error("federation remote receipt mismatch");
  return { published: true, remote: remoteId, header: created.envelope.header, receipt };
}

function nextRemoteCursor(value: unknown, previous: string, seen: Set<string>): string {
  // The built-in relay returns increasing integers. Other v1 providers can
  // issue opaque continuation strings. Never persist an empty or repeated one.
  if (typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value) && value > 0))
    throw new Error("invalid federation cursor");
  const cursor = String(value);
  if (!cursor.trim() || cursor.length > 4096 || seen.has(cursor) || /^-\d+$/.test(cursor))
    throw new Error("invalid federation cursor");
  if (/^\d+$/.test(cursor) && (!Number.isSafeInteger(Number(cursor)) || Number(cursor) < 1 ||
      (/^\d*$/.test(previous) && Number(cursor) <= Number(previous)))) {
    throw new Error("invalid federation cursor");
  }
  seen.add(cursor);
  return cursor;
}

export async function pullRemote(config: BusinessWikiConfig, store: Store, remoteId: string, apply = false): Promise<Record<string, unknown>> {
  const remote = remoteDefinition(config, remoteId);
  const team = String(federationConfig(config).team_id ?? "");
  if (!team) throw new Error("federation.team_id is required for remote pulls");
  const feed = sha256(stableJson([team, remote.url])).slice(0, 24);
  const cursorKey = `federation:remote:${remoteId}:${feed}:cursor`;
  const cursor = store.getState(cursorKey) ?? "";
  const response = await remoteRequest(remote, `/v1/federation/packages?team_id=${encodeURIComponent(team)}&cursor=${encodeURIComponent(cursor)}`);
  if (!response.ok) throw new Error(`federation remote pull failed with HTTP ${response.status}`);
  const payload = object(await response.json());
  if ((payload.team_id !== undefined && payload.team_id !== team) || !Array.isArray(payload.items))
    throw new Error("unexpected federation feed");
  const values = payload.items;
  let safe = true;
  let previous = cursor;
  const positions = new Set([cursor]);
  const results: Array<Record<string, unknown>> = [];
  let nextCursor = cursor;
  for (const raw of values) {
    const item = object(raw);
    try {
      const position = nextRemoteCursor(item.cursor, previous, positions);
      const envelopeRaw = Buffer.from(String(item.envelope_base64 ?? ""), "base64");
      // The signed envelope always authenticates team, publisher and package.
      // Reject discrepancies in any duplicate metadata supplied by the relay.
      if (item.envelope_sha256 !== undefined && sha256(envelopeRaw) !== item.envelope_sha256)
        throw new Error("federation transfer checksum mismatch");
      const knowledgePackage = await openEnvelope(config, envelopeRaw);
      if (item.package_id !== undefined && item.package_id !== knowledgePackage.manifest.package_id)
        throw new Error("unexpected federation package identity");
      const preview = previewPackage(store, knowledgePackage);
      safe &&= preview.safe_to_apply;
      previous = position;
      let application: Record<string, unknown> | null = null;
      if (apply) {
        if (!preview.safe_to_apply) throw new Error("remote package has immutable ID conflicts");
        application = await applyPackage(config, store, knowledgePackage, knowledgePackage.sha256);
        nextCursor = position;
      }
      results.push({ cursor: item.cursor, preview, ...(application ? { application } : {}) });
    } catch (error) {
      safe = false;
      results.push({ cursor: item.cursor, error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
      if (apply) break;
    }
  }
  if (apply && nextCursor !== cursor) store.setState(cursorKey, nextCursor);
  return { preview_only: !apply, safe_to_apply: safe, remote: remoteId, cursor, next_cursor: nextCursor, packages: results };
}

function remoteDefinition(config: BusinessWikiConfig, id: string): JsonObject {
  const remotes = Array.isArray(federationConfig(config).remotes) ? (federationConfig(config).remotes as unknown[]) : [];
  const remote = remotes.map(object).find((item) => item.id === id);
  if (!remote) throw new Error(`unknown federation remote: ${id}`);
  return remote;
}
