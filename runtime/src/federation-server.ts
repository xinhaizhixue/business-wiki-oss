import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { MAX_PACKAGE_BYTES } from "./exchange.js";
import { redactText, sha256, utcNow } from "./util.js";

interface ServerClient {
  id: string;
  token_sha256: string;
  team_ids: string[];
  can_publish: boolean;
  can_read: boolean;
}

interface ServerConfig {
  host?: string;
  port?: number;
  database: string;
  tls_cert?: string;
  tls_key?: string;
  clients: ServerClient[];
  max_items_per_pull?: number;
  requests_per_minute?: number;
}

interface EnvelopeHeader {
  format?: unknown;
  format_version?: unknown;
  team_id?: unknown;
  package_id?: unknown;
  publisher_key_id?: unknown;
  sequence?: unknown;
  created_at?: unknown;
}

function privateConfig(path: string): ServerConfig {
  const resolved = resolve(path);
  const metadata = lstatSync(resolved);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) {
    throw new Error("federation server config must be a private regular file (0600)");
  }
  const value: unknown = JSON.parse(readFileSync(resolved, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("federation server config is invalid");
  const config = value as ServerConfig;
  if (!config.database || !Array.isArray(config.clients)) throw new Error("federation server config requires database and clients");
  if (Boolean(config.tls_cert) !== Boolean(config.tls_key)) throw new Error("provide both tls_cert and tls_key");
  if (config.tls_key) {
    const key = lstatSync(resolve(config.tls_key));
    if (!key.isFile() || (key.mode & 0o077) !== 0) throw new Error("the federation TLS key must be a private regular file");
  }
  if (!config.tls_key && !["127.0.0.1", "::1", "localhost"].includes(config.host ?? "127.0.0.1"))
    throw new Error("a non-loopback federation server requires TLS");
  for (const setting of [config.max_items_per_pull, config.requests_per_minute]) {
    if (setting !== undefined && (!Number.isSafeInteger(setting) || setting < 1)) throw new Error("invalid federation server limit");
  }
  const ids = new Set<string>();
  const tokens = new Set<string>();
  for (const client of config.clients) {
    if (!client || typeof client.id !== "string" || !client.id.trim() ||
        typeof client.token_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(client.token_sha256) ||
        ids.has(client.id) || tokens.has(client.token_sha256) ||
        !Array.isArray(client.team_ids) || client.team_ids.some(team => typeof team !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(team)) ||
        [client.can_publish, client.can_read].some(value => value !== undefined && typeof value !== "boolean"))
      throw new Error("invalid or duplicated federation client");
    ids.add(client.id);
    tokens.add(client.token_sha256);
  }
  return config;
}

function database(config: ServerConfig): DatabaseSync {
  const path = resolve(config.database);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (!metadata) closeSync(openSync(path, "wx", 0o600));
  else if (!metadata.isFile() || metadata.nlink !== 1) throw new Error("unsafe federation database path");
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS packages(
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT NOT NULL,
      package_id TEXT NOT NULL,
      publisher_key_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      envelope_sha256 TEXT NOT NULL,
      envelope BLOB NOT NULL,
      created_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      UNIQUE(team_id, package_id),
      UNIQUE(team_id, publisher_key_id, sequence)
    );
    CREATE INDEX IF NOT EXISTS idx_federation_packages_feed ON packages(team_id,cursor);
  `);
  return db;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const payload = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

async function body(request: IncomingMessage, maximum: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maximum) {
        request.destroy();
        rejectPromise(new Error("request body exceeds limit"));
      } else chunks.push(chunk);
    });
    request.on("end", () => resolvePromise(Buffer.concat(chunks)));
    request.on("error", rejectPromise);
  });
}

function clientFor(config: ServerConfig, request: IncomingMessage): ServerClient | null {
  const authorization = request.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match?.[1]) return null;
  const digest = sha256(match[1]);
  return config.clients.find((client) => client.token_sha256 === digest) ?? null;
}

function envelopeHeader(value: Buffer): EnvelopeHeader {
  const parsed: unknown = JSON.parse(value.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("envelope must be an object");
  const header = (parsed as { header?: unknown }).header;
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new Error("envelope header is missing");
  const result = header as EnvelopeHeader;
  if (
    result.format !== "business-wiki-federation-envelope" ||
    result.format_version !== 1 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(result.team_id ?? "")) ||
    !/^bwp-[0-9a-f]{24}$/.test(String(result.package_id ?? "")) ||
    !/^ed25519-[0-9a-f]{24}$/.test(String(result.publisher_key_id ?? "")) ||
    !Number.isSafeInteger(result.sequence) || Number(result.sequence) < 1 ||
    !Number.isFinite(Date.parse(String(result.created_at ?? "")))
  ) {
    throw new Error("envelope header is invalid");
  }
  return result;
}

export async function serveFederation(configPath: string): Promise<void> {
  const config = privateConfig(configPath);
  const db = database(config);
  // The file is the authority for every new transfer. Policy changes need no
  // restart. Never apply a new client's grant to a different database/listener.
  function livePolicy(response: ServerResponse) {
    try {
      const current = privateConfig(configPath);
      if (current.database === config.database && current.host === config.host && current.port === config.port &&
        current.tls_cert === config.tls_cert && current.tls_key === config.tls_key) return current;
    } catch { /* A partial replacement must not retain a previous grant. */ }
    json(response, 503, { error: "federation policy unavailable" });
    return null;
  }
  const rates = new Map<string, { minute: number; count: number }>();
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      if (request.method === "GET" && request.url === "/healthz") {
        json(response, 200, { status: "ok", time: utcNow() });
        return;
      }
      const policy = livePolicy(response);
      if (!policy) return;
      const client = clientFor(policy, request);
      if (!client) {
        json(response, 401, { error: "unauthorized" });
        return;
      }
      const minute = Math.floor(Date.now() / 60_000);
      const rate = rates.get(client.id);
      const current = rate?.minute === minute ? { minute, count: rate.count + 1 } : { minute, count: 1 };
      rates.set(client.id, current);
      if (current.count > Number(policy.requests_per_minute ?? 120)) {
        json(response, 429, { error: "rate limit exceeded" });
        return;
      }
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "POST" && url.pathname === "/v1/federation/packages") {
        if (client.can_publish !== true) {
          json(response, 403, { error: "publish denied" });
          return;
        }
        const raw = await body(request, MAX_PACKAGE_BYTES * 2);
        const latest = livePolicy(response);
        if (!latest) return;
        const publisher = clientFor(latest, request);
        if (!publisher?.can_publish || publisher.id !== client.id) {
          json(response, 403, { error: "publish authorization changed" });
          return;
        }
        const header = envelopeHeader(raw);
        const teamId = String(header.team_id);
        if (request.headers["idempotency-key"] !== undefined && request.headers["idempotency-key"] !== header.package_id) {
          json(response, 400, { error: "idempotency key does not match this package" });
          return;
        }
        if (!client.team_ids.includes(teamId) || !publisher.team_ids.includes(teamId)) {
          json(response, 403, { error: "team denied" });
          return;
        }
        let cursor: number;
        try {
          const result = db
            .prepare(
              `INSERT INTO packages(team_id,package_id,publisher_key_id,sequence,envelope_sha256,envelope,created_at,received_at)
               VALUES(?,?,?,?,?,?,?,?)`,
            )
            .run(
              teamId,
              String(header.package_id),
              String(header.publisher_key_id),
              Number(header.sequence),
              sha256(raw),
              raw,
              String(header.created_at),
              utcNow(),
            );
          cursor = Number(result.lastInsertRowid);
        } catch (error) {
          if (!String(error).includes("UNIQUE")) throw error;
          const row = db.prepare("SELECT cursor,envelope_sha256 FROM packages WHERE team_id=? AND package_id=?").get(teamId, String(header.package_id)) as
            | { cursor: number; envelope_sha256: string }
            | undefined;
          if (!row || row.envelope_sha256 !== sha256(raw)) {
            json(response, 409, { error: "idempotency conflict" });
            return;
          }
          cursor = row.cursor;
        }
        json(response, 200, { accepted: true, cursor, package_id: header.package_id, envelope_sha256: sha256(raw) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/federation/packages") {
        if (client.can_read !== true) {
          json(response, 403, { error: "read denied" });
          return;
        }
        if (["team_id", "cursor", "limit"].some(name => url.searchParams.getAll(name).length > 1))
          throw new Error("duplicate federation parameters");
        const requestedTeam = url.searchParams.get("team_id");
        const teamId = requestedTeam || (client.team_ids.length === 1 ? client.team_ids[0] : "");
        if (!teamId || !client.team_ids.includes(teamId)) {
          json(response, 400, { error: "team_id is required and must be authorized" });
          return;
        }
        const cursor = Number(url.searchParams.get("cursor") ?? 0);
        const requestedLimit = Number(url.searchParams.get("limit") ?? policy.max_items_per_pull ?? 50);
        if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1)
          throw new Error("invalid federation page");
        const limit = Math.min(requestedLimit, policy.max_items_per_pull ?? 200, 200);
        const rows: Array<{ cursor: number; package_id: string; envelope_sha256: string; envelope: Uint8Array; created_at: string }> = [];
        const feed = db.prepare("SELECT cursor,package_id,envelope_sha256,envelope,created_at FROM packages WHERE team_id=? AND cursor>? ORDER BY cursor LIMIT ?");
        // Cap a batch in bytes too. A single large valid package can still be retrieved.
        let size = 0;
        for (const row of feed.iterate(teamId, cursor, limit)) {
          const item = row as typeof rows[number];
          size += item.envelope.byteLength;
          if (rows.length && size > 16 * 1024 * 1024) break;
          rows.push(item);
        }
        json(response, 200, {
          team_id: teamId,
          cursor,
          next_cursor: rows.at(-1)?.cursor ?? cursor,
          items: rows.map((row) => ({
            cursor: String(row.cursor),
            package_id: row.package_id,
            envelope_sha256: row.envelope_sha256,
            created_at: row.created_at,
            envelope_base64: Buffer.from(row.envelope).toString("base64"),
          })),
        });
        return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      json(response, 400, { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) });
    }
  };
  const server = config.tls_cert && config.tls_key
    ? createHttpsServer({ cert: readFileSync(resolve(config.tls_cert)), key: readFileSync(resolve(config.tls_key)) }, (request, response) => void handler(request, response))
    : createHttpServer((request, response) => void handler(request, response));
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(Number(config.port ?? 8780), config.host ?? "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("federation server has no assigned address");
  process.stdout.write(`${JSON.stringify({ status: "ready", host: config.host ?? "127.0.0.1", port: address.port, tls: Boolean(config.tls_cert) })}\n`);
  await new Promise<void>((resolvePromise) => {
    const stop = (): void => {
      server.close(() => resolvePromise());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  db.close();
}
