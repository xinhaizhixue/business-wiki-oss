#!/usr/bin/env node
// Synthetic evidence, real processes. Only the disposable clients trust the
// one-use TLS certificate. No machine configuration or keychain is changed.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { loadConfig } from "../runtime/dist/src/config.js";
import { readPackage } from "../runtime/dist/src/exchange.js";
import { Publisher } from "../runtime/dist/src/publisher.js";
import { Store } from "../runtime/dist/src/store.js";

const { values } = parseArgs({ options: { tarball: { type: "string" } } });
const project = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
const root = mkdtempSync(join(tmpdir(), "wiki-federation-"));
const executable = promisify(execFile);
const sha = value => createHash("sha256").update(value).digest("hex");
const env = {
  HOME: root, TMPDIR: root, PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0", LANG: "en_US.UTF-8",
};
const directory = name => {
  const path = join(root, name);
  mkdirSync(path, { mode: 0o700, recursive: true });
  return path;
};
const json = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
const rawJson = path => JSON.parse(readFileSync(path, "utf8"));
const report = { version: pkg.version, node: process.version, platform: process.platform, started: new Date().toISOString(), checks: [] };
const passed = (check, details = {}) => report.checks.push({ check, ...details });
let cli;
async function install() {
  let source = project;
  if (values.tarball) {
    const tarball = resolve(values.tarball);
    const prefix = directory("installed");
    await executable("npm", ["install", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", tarball], {
      cwd: root, timeout: 60_000, env: { ...env, npm_config_cache: join(root, "cache"),
        npm_config_userconfig: join(root, "empty.npmrc"), npm_config_globalconfig: join(root, "global.npmrc"), npm_config_update_notifier: "false" },
    });
    source = join(prefix, "node_modules", pkg.name);
    report.tarball_sha256 = sha(readFileSync(tarball));
  }
  const installed = rawJson(join(source, "package.json"));
  assert.equal(installed.name, pkg.name);
  assert.equal(installed.version, pkg.version);
  cli = join(source, installed.bin[pkg.name]);
  report.runtime_sha256 = sha(readFileSync(join(source, "src", "brainwiki", "resources", "runtime-ts", pkg.name + ".mjs")));
}

const cert = join(root, "loopback.crt");
const key = join(root, "loopback.key");
async function certificate() {
  const config = join(root, "tls.conf");
  writeFileSync(config, [
    "[req]", "prompt=no", "distinguished_name=subject", "x509_extensions=server",
    "[subject]", "CN=localhost", "[server]", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "extendedKeyUsage=serverAuth", "keyUsage=digitalSignature,keyEncipherment", "basicConstraints=critical,CA:FALSE",
  ].join("\n") + "\n");
  await executable("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-config", config], { env, cwd: root, timeout: 30_000 });
  chmodSync(key, 0o600);
}

async function invoke(cwd, args, extra = {}, expectedStatus = 0) {
  const options = { cwd, env: { ...env, HOME: cwd, ...extra }, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 };
  let result;
  try {
    const { stdout, stderr } = await executable(process.execPath, [cli, ...args], options);
    result = { code: 0, stdout, stderr };
  } catch (error) {
    if (error.killed || typeof error.code !== "number") throw error;
    result = error;
  }
  assert.equal(result.code, expectedStatus, `${args[0]} exited ${result.code}: ${result.stderr.slice(-400)}`);
  if (result.code && !result.stdout) return { error: result.stderr };
  return JSON.parse(result.stdout);
}

const team = "greenhouse";
const sharedKey = randomBytes(32).toString("base64");
const writer = randomBytes(32).toString("hex");
const reader = randomBytes(32).toString("hex");
const tls = { NODE_EXTRA_CA_CERTS: cert };
const transfer = { ...tls, GARDEN_CONTENT_KEY: sharedKey };
const writeEnv = { ...transfer, GARDEN_ACCESS: writer };
const readEnv = { ...transfer, GARDEN_ACCESS: reader };

async function instance(name) {
  const workspace = directory(name);
  const run = (args, vars, expected) => invoke(workspace, args, vars, expected);
  const { brain_home: home } = await run(["init", "--workspace", workspace, "--repos", "none", "--name", name]);
  const configPath = join(home, "config.json");
  const save = patch => json(configPath, { ...rawJson(configPath), ...patch });
  const config = loadConfig(home);
  const store = new Store(config, { readOnly: false });
  const keys = await run(["federate", "keygen", "--private-key", join(workspace, "signing.pem"),
    "--public-key", join(workspace, "publisher.pem")]);
  assert.equal(statSync(keys.private_key).mode & 0o077, 0);
  const trust = { key_id: keys.key_id, public_key: keys.public_key };
  const configure = (fields = {}) => save({ federation: {
    team_id: team, member_id: name, member_roles: ["gardener"], encryption_key_env: "GARDEN_CONTENT_KEY",
    signing_private_key: keys.private_key, default_roles: ["gardener"], ...fields,
  } });
  async function page(slug, text, scope = "workspace", includeEvent = false) {
    const { source_id } = await run(["remember", text, "--title", slug]);
    const refs = [{ source_id, locator: "manual:1" }];
    if (includeEvent) {
      const id = "evt-pruning";
      store.importSpooledEvent({
        id, event_type: "Stop", session_id: "example-session", cwd: workspace, priority: 1,
        payload: { message: "Synthetic discussion of seasonal pruning." }, created_at: new Date().toISOString(),
      });
      refs.push({ source_id: id, locator: "session:1" });
    }
    const result = new Publisher(config, store).publish({
      decision: "publish", risk: "low", reason: "Example horticulture material", issues: [],
      pages: [{ slug, title: slug, page_type: "reference", summary: text, body: text,
        memory_scope: scope, retention: "durable", retention_until: "", validity_scope: "Greenhouse",
        aliases: [], links: [], tags: [], status: "verified", confidence: 0.95, sources: refs,
        claims: [{ text, status: "verified", confidence: 0.95, evidence: refs }] }],
    }, "Synthetic horticulture example");
    assert.equal(result.published, true);
    return source_id;
  }
  return { workspace, home, run, store, page, configure, save, trust };
}

async function directories(a, b) {
  const drop = directory("plain");
  chmodSync(drop, 0o750);
  const publish = (...args) => ["federate", "publish", "--directory", drop, ...args];
  const pull = (...args) => ["federate", "pull", "--directory", drop, ...args];
  const shared = await a.page("orchids", "Check orchid roots every Thursday.", "workspace", true);
  const personal = await a.page("notes", "One private note about the home garden.", "personal");
  const own = "Locally check the roots each Tuesday.";
  await b.page("orchids", own);
  const plain = await a.run(publish("--group-readable"));
  assert.equal(plain.secure_envelope, false);
  assert.equal(statSync(plain.path).mode & 0o777, 0o640);
  assert.equal(statSync(drop).mode & 0o777, 0o750);
  const contents = await readPackage(readFileSync(plain.path));
  assert.equal(contents.manifest.format, "business-wiki-knowledge-package");
  assert.deepEqual(contents.sources.map(item => item.source_id), [shared]);
  assert.deepEqual(contents.pages.map(item => item.slug), ["orchids"]);
  assert.equal(contents.events.length, 0);
  const preview = await b.run(pull());
  assert.equal(preview.safe_to_apply, true);
  assert.equal(preview.packages[0].preview.plan.page_snapshot_conflicts, 1);
  assert.equal(preview.will_queue, 1);
  assert.equal(b.store.evidenceRecords([shared]).length, 0);
  const applied = await b.run(pull("--apply"));
  assert.equal(applied.packages[0].application.inserted_sources, 1);
  assert.equal(b.store.evidenceRecords([shared]).length, 1);
  assert.equal(b.store.evidenceRecords([personal]).length, 0);
  assert.equal(b.store.wikiPage("orchids").body, own);
  const repeated = await b.run(pull("--apply"));
  assert.equal(repeated.packages[0].application.inserted_sources, 0);
  assert.equal(repeated.packages[0].preview.plan.duplicate_sources, 1);
  assert.match((await a.run(publish("--member", "receiver"), {}, 1)).error, /protected federation/);
  const selected = await a.run(publish("--scope", "personal"));
  assert.deepEqual((await readPackage(readFileSync(selected.path))).sources.map(item => item.source_id), [personal]);
  assert.equal(statSync(selected.path).mode & 0o777, 0o600);
  passed("plain directory, scope, raw-event exclusion, preview, duplicate and snapshot conflict",
    { queued: preview.will_queue, local_page_preserved: true });

  const protectedDrop = directory("signed");
  chmodSync(protectedDrop, 0o750);
  const send = (...args) => ["federate", "publish", "--directory", protectedDrop, ...args];
  const read = (...args) => ["federate", "pull", "--directory", protectedDrop, ...args];
  const trust = { trusted_publishers: [a.trust, b.trust] };
  a.configure();
  b.configure();
  assert.match((await a.run(send("--member"), transfer, 1)).error, /non-empty value/);
  assert.match((await a.run(send("--members", "receiver"), transfer, 1)).error, /unsupported federation option/);
  assert.match((await a.run(send("--remote", "garden"), transfer, 1)).error, /exactly one/);
  assert.match((await a.run(send("--directory", drop), transfer, 1)).error, /exactly one/);
  const first = await a.run(send(), transfer);
  assert.deepEqual(first.header.audience, { members: [], roles: ["gardener"] });
  assert.equal(first.header.format, "business-wiki-federation-envelope");
  assert.equal(statSync(protectedDrop).mode & 0o777, 0o750);
  const untrusted = await b.run(read("--apply"), transfer, 1);
  assert.match(untrusted.packages[0].error, /untrusted federation publisher/);
  assert.equal(untrusted.next_cursor, 0);
  b.configure({ ...trust, member_roles: ["visitor"] });
  const denied = await b.run(read("--apply"), transfer, 1);
  assert.match(denied.packages[0].error, /ACL/);
  assert.equal(denied.next_cursor, 0);
  b.configure(trust);
  assert.equal((await b.run(read(), transfer)).next_cursor, 0);
  assert.equal((await b.run(read("--apply"), transfer)).next_cursor, 1);
  const second = await a.run(send("--member", "receiver", "--include-events"), transfer);
  assert.deepEqual(second.header.audience, { members: ["receiver"], roles: [] });
  assert.equal(second.package.counts.events, 1);
  const accepted = await b.run(read("--apply"), transfer);
  assert.equal(accepted.next_cursor, 2);
  assert.equal(accepted.packages[0].application.inserted_events, 1);
  // A late publication from a second signer starts at 1, below A's watermark.
  const other = await b.run(send("--role", "gardener"), transfer);
  assert.equal(other.header.sequence, 1);
  const late = await b.run(read("--apply"), transfer);
  assert.equal(late.package_count, 1);
  assert.equal(late.next_cursor, 2);
  assert.equal((await b.run(read("--apply"), transfer)).package_count, 0);
  passed("protected directory, publisher trust, explicit member and role, late signer and retry",
    { refused_without_trust: true, refused_wrong_role: true, signers: 2, final_pending: 0 });
  return shared;
}


function direct(url, token, data) {
  return new Promise((accept, reject) => {
    const req = request(url, { method: data ? "POST" : "GET", ca: readFileSync(cert),
      headers: token ? { authorization: "Bearer " + token } : {} }, response => {
      const chunks = [];
      response.on("data", value => chunks.push(value));
      response.once("error", reject);
      response.once("end", () => {
        try { accept({ status: response.statusCode, json: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (error) { reject(error); }
      });
    });
    req.once("error", reject);
    req.setTimeout(10_000, () => req.destroy(new Error("local TLS request timed out")));
    req.end(data);
  });
}

async function startServer(file) {
  const runtime = join(dirname(dirname(cli)), "src", "brainwiki", "resources", "runtime-ts", pkg.name + ".mjs");
  const child = spawn(process.execPath, ["--no-warnings", runtime, "federate", "serve", "--config", file], {
    env, cwd: root, stdio: ["ignore", "pipe", "pipe"],
  });
  let error = "";
  child.stderr.on("data", chunk => { error += chunk; });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await closed; } finally { clearTimeout(kill); }
  };
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(15_000) }),
      closed.then(() => { throw new Error("Federation listener exited before readiness: " + error.slice(-400)); }),
    ]);
    const ready = JSON.parse(line);
    assert.equal(ready.status, "ready");
    assert.ok(ready.tls && ready.port > 0 && ready.host === "127.0.0.1");
    return { port: ready.port, base: "https://127.0.0.1:" + ready.port, stop };
  } catch (failure) {
    await stop();
    throw failure;
  } finally { lines.close(); }
}

async function remoteExchange(a, b, shared) {
  const path = join(root, "server.json");
  const config = {
    host: "127.0.0.1", port: 0, database: join(root, "federation.db"),
    tls_cert: cert, tls_key: key, max_items_per_pull: 1,
    clients: [
      { id: "push", token_sha256: sha(writer), can_read: false, can_publish: true, team_ids: [team] },
      { id: "pull", token_sha256: sha(reader), can_read: true, can_publish: false, team_ids: [team, "annex"] },
    ],
  };
  const serve = ["federate", "serve", "--config", path];
  json(path, { ...config, tls_key: null });
  assert.match((await a.run(serve, {}, 1)).error, /both tls_cert and tls_key/);
  json(path, { ...config, clients: [{ ...config.clients[0], can_read: "false" }] });
  assert.match((await a.run(serve, {}, 1)).error, /invalid or duplicated federation client/);
  json(path, config);
  let server = await startServer(path);
  try {
    const endpoint = server.base + "/v1/federation/packages";
    const feed = endpoint + "?team_id=" + team;
    assert.equal((await direct(server.base + "/healthz")).json.status, "ok");
    assert.equal((await direct(feed)).status, 401);
    assert.equal((await direct(feed, writer)).status, 403);
    assert.equal((await direct(endpoint + "?team_id=elsewhere", reader)).status, 400);
    assert.equal((await direct(feed + "&cursor=-1", reader)).status, 400);
    const remotes = [{ id: "garden", url: server.base, authorization_env: "GARDEN_ACCESS" }];
    const recipient = { remotes, trusted_publishers: [a.trust] };
    a.configure({ remotes });
    b.configure(recipient);
    const publish = ["federate", "publish", "--remote", "garden"];
    const preview = ["federate", "pull", "--remote", "garden"];
    const apply = [...preview, "--apply"];
    // Without the one-use certificate in this subprocess trust must fail.
    assert.match((await b.run(preview, { GARDEN_ACCESS: reader }, 1)).error, /fetch failed|certificate/i);
    assert.match((await a.run(publish, readEnv, 1)).error, /403/);
    assert.match((await b.run(preview, writeEnv, 1)).error, /403/);
    assert.match((await b.run(preview, transfer, 1)).error, /missing federation remote authorization/);
    const herb = await a.page("herbs", "Use wooden trays for rosemary cuttings.");
    const first = await a.run(publish, writeEnv);
    assert.equal(first.receipt.accepted, true);
    assert.equal(first.receipt.cursor, 1);
    const { json: { items } } = await direct(feed, reader);
    assert.equal(items.length, 1);
    const envelope = Buffer.from(items[0].envelope_base64, "base64");
    assert.equal(sha(envelope), first.receipt.envelope_sha256);
    assert.equal(envelope.includes("rosemary"), false);
    // Change the original policy file while serving. Check the same package,
    // the unaffected reader and a denied request during invalid configuration.
    json(path, { ...config, clients: [config.clients[0], { ...config.clients[1], team_ids: ["annex"] }] });
    assert.equal((await direct(feed, reader)).status, 400);
    assert.equal((await direct(endpoint + "?team_id=annex", reader)).status, 200);
    json(path, { ...config, clients: [config.clients[1]] });
    assert.equal((await direct(endpoint, writer, envelope)).status, 401);
    assert.equal((await direct(feed, reader)).json.items[0].package_id, items[0].package_id);
    json(path, { ...config, clients: null });
    assert.equal((await direct(feed, reader)).status, 503);
    json(path, config);
    const repeat = await direct(endpoint, writer, envelope);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.cursor, first.receipt.cursor);
    const conflict = await direct(endpoint, writer, Buffer.concat([envelope, Buffer.from("\n")]));
    assert.equal(conflict.status, 409);
    passed("self-hosted TLS, isolated trust store, tokens, team routing and idempotency",
      { unauthenticated: 401, wrong_access: 403, conflicting_receipt: 409, duplicate_cursor: repeat.json.cursor });

    b.configure({ remotes, trusted_publishers: [] });
    const refused = await b.run(apply, readEnv, 1);
    assert.match(refused.packages[0].error, /untrusted/);
    assert.equal(refused.next_cursor, "");
    b.configure(recipient);
    const check = await b.run(preview, readEnv);
    assert.equal(check.safe_to_apply, true);
    assert.equal(check.packages[0].preview.plan.new_sources, 1);
    assert.equal(check.next_cursor, "");
    assert.equal(b.store.evidenceRecords([herb]).length, 0);

    // Deliberately introduce one inconsistency in the disposable receiver,
    // then restore exactly its fixture hash. The client must not overwrite it.
    const db = b.store.connect();
    try {
      const select = db.prepare("SELECT content_hash FROM sources WHERE id=?");
      const update = db.prepare("UPDATE sources SET content_hash=? WHERE id=? AND content_hash=?");
      const original = select.get(shared).content_hash;
      const collision = sha("synthetic disagreement");
      assert.equal(update.run(collision, shared, original).changes, 1);
      const blocked = await b.run(preview, readEnv);
      assert.equal(blocked.safe_to_apply, false);
      assert.equal(blocked.packages[0].preview.plan.hard_conflicts, 1);
      const rejected = await b.run(apply, readEnv, 1);
      assert.equal(rejected.next_cursor, "");
      assert.match(rejected.packages[0].error, /immutable ID conflicts/);
      assert.equal(select.get(shared).content_hash, collision);
      assert.equal(select.get(herb), undefined);
      assert.equal(update.run(original, shared, collision).changes, 1);
    } finally { db.close(); }
    const accepted = await b.run(apply, readEnv);
    assert.equal(accepted.packages[0].application.inserted_sources, 1);
    assert.equal(accepted.next_cursor, "1");
    assert.equal(b.store.evidenceRecords([herb]).length, 1);

    const revised = await a.page("cacti", "Use dry mineral soil for the cactus collection.");
    const second = await a.run([...publish, "--member", "receiver"], writeEnv);
    assert.equal(second.receipt.cursor, 2);
    assert.equal((await direct(feed + "&limit=99", reader)).json.items.length, 1);
    // Restart using the same private database, then continue after the last
    // accepted package. An ACL failure must never consume a feed cursor.
    await server.stop();
    json(path, { ...config, port: server.port });
    server = await startServer(path);
    b.configure({ ...recipient, member_id: "visitor" });
    const denied = await b.run(apply, readEnv, 1);
    assert.equal(denied.next_cursor, "1");
    assert.match(denied.packages[0].error, /ACL/);
    b.configure(recipient);
    const resumed = await b.run(apply, readEnv);
    assert.equal(resumed.cursor, "1");
    assert.equal(resumed.next_cursor, "2");
    assert.equal(resumed.packages[0].application.inserted_sources, 1);
    assert.equal(b.store.evidenceRecords([revised]).length, 1);
    assert.deepEqual((await b.run(apply, readEnv)).packages, []);
    passed("immutable conflict, no partial import, restart, denied audience, cursor resume and replay",
      { hard_conflicts: 1, accepted_cursors: [1, 2], replay_items: 0 });
  } finally { await server.stop(); }
}


async function customRelay(a, b) {
  // A minimal v1 provider can use an opaque cursor and omit envelope metadata.
  // Exercise it separately from the built-in relay and its numeric cursors.
  let envelope;
  const cursor = "page:1+/==";
  let mode = "wrong-receipt";
  const service = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    const send = value => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    const url = new URL(req.url, "https://127.0.0.1");
    if (url.pathname !== "/v1/federation/packages") return res.writeHead(404).end();
    if (req.method === "POST" && req.headers.authorization === "Bearer " + writer) {
      const data = [];
      for await (const chunk of req) data.push(chunk);
      envelope = Buffer.concat(data).toString("base64");
      return send(mode === "wrong-receipt" ? { accepted: true, package_id: "unrelated" } : { accepted: true });
    }
    if (req.method !== "GET" || req.headers.authorization !== "Bearer " + reader) return res.writeHead(403).end();
    if (url.searchParams.get("team_id") !== team) return res.writeHead(400).end();
    const item = { cursor, envelope_base64: envelope };
    if (mode === "wrong-checksum") item.envelope_sha256 = "0".repeat(64);
    const complete = url.searchParams.get("cursor") === cursor;
    send({ items: complete && mode !== "repeated-cursor" ? [] : [item] });
  });
  try {
    service.listen(0, "127.0.0.1");
    await once(service, "listening");
    const remotes = [{ id: "garden", url: "https://127.0.0.1:" + service.address().port, authorization_env: "GARDEN_ACCESS" }];
    a.configure({ remotes });
    b.configure({ remotes, trusted_publishers: [a.trust] });
    const publish = ["federate", "publish", "--remote", "garden"];
    const apply = ["federate", "pull", "--remote", "garden", "--apply"];
    assert.match((await a.run(publish, writeEnv, 1)).error, /receipt mismatch/);
    mode = "wrong-checksum";
    assert.equal((await a.run(publish, writeEnv)).published, true);
    const failed = await b.run(apply, readEnv, 1);
    assert.equal(failed.next_cursor, "");
    assert.match(failed.packages[0].error, /transfer checksum mismatch/);
    mode = "minimal";
    const ok = await b.run(apply, readEnv);
    assert.equal(ok.next_cursor, cursor);
    assert.equal(ok.packages[0].application.inserted_sources, 0);
    mode = "repeated-cursor";
    const repeated = await b.run(apply, readEnv, 1);
    assert.match(repeated.packages[0].error, /invalid federation cursor/);
    assert.equal(repeated.next_cursor, cursor);
    mode = "minimal";
    assert.deepEqual((await b.run(apply, readEnv)).packages, []);
    passed("minimal v1 HTTPS relay, opaque cursor, endpoint isolation and transfer consistency",
      { rejected_mismatched_receipt: true, rejected_bad_checksum: true, rejected_repeated_cursor: true });
  } finally { await new Promise(done => service.close(done)); }
}

async function connectors(b) {
  const inbox = join(b.workspace, "inbox");
  mkdirSync(inbox, { mode: 0o700 });
  writeFileSync(join(inbox, "a.md"), "The north bench needs fresh labels.\n");
  writeFileSync(join(inbox, "b.md"), "The south bench needs new shade cloth.\n");
  mkdirSync(join(inbox, ".business-wiki"));
  writeFileSync(join(inbox, ".business-wiki", "private.md"), "Synthetic private state.");
  symlinkSync(join(inbox, "a.md"), join(inbox, "link.md"));
  const executablePath = join(b.workspace, "garden-feed.mjs");
  const program = `#!/usr/bin/env node
const env = process.env;
const saved = JSON.parse(env.BUSINESS_WIKI_OSS_CONNECTOR_CHECKPOINT);
if (env.GARDEN_HIDDEN || env.GARDEN_ACCESS || env.GARDEN_CONTENT_KEY || env.BUSINESS_WIKI_PRIVATE_TEST ||
    env.BUSINESS_WIKI_OSS_CONNECTOR_ID !== "process" ||
    env.BUSINESS_WIKI_CONNECTOR_ID !== "process" ||
    env.BUSINESS_WIKI_CONNECTOR_CHECKPOINT !== env.BUSINESS_WIKI_OSS_CONNECTOR_CHECKPOINT)
  throw new Error("unexpected environment");
if (env.GARDEN_PHASE === "after") {
  if (saved.item_count !== 2 || !saved.output_hash) throw new Error("missing completion checkpoint");
} else {
  if (Object.keys(saved).length) throw new Error("checkpoint advanced before all items succeeded");
  const item = id => ({ external_id: id, title: "Irrigation " + id, version: "1",
    kind: "reference", original_uri: "garden://irrigation/" + id, text: "Check the flow at nozzle " + id });
  console.log(JSON.stringify(item("west")));
  console.log(env.GARDEN_PHASE === "fail" ? "{}" : JSON.stringify(item("east")));
}
`;
  writeFileSync(executablePath, program, { mode: 0o700 });
  const auth = "Bearer " + randomBytes(32).toString("hex");
  let edition = "bundle-one", fail = true;
  const received = [];
  const http = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.url !== "/feed" || req.headers.authorization !== auth) {
      res.writeHead(401).end();
      return;
    }
    const current = '"' + edition + '"';
    received.push(req.headers["if-none-match"] ?? null);
    if (req.headers["if-none-match"] === current) {
      res.writeHead(304).end();
      return;
    }
    const item = name => ({ external_id: name, title: "Tray " + name, version: edition,
      original_uri: "garden://trays/" + name, text: "Tray " + name + " position for " + edition });
    res.writeHead(200, { "content-type": "application/json", etag: current });
    res.end(JSON.stringify({ items: [item("one"), fail ? {} : item("two")] }));
  });
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const port = http.address().port;
    const files = { id: "inbox", type: "directory", path: "inbox", max_file_bytes: 4 };
    const processPlugin = { id: "process", type: "process-v1", executable: executablePath,
      sha256: sha(program), environment: ["GARDEN_PHASE", "BUSINESS_WIKI_PRIVATE_TEST", "BUSINESS_WIKI_CONNECTOR_ID", "BUSINESS_WIKI_OSS_CONNECTOR_CHECKPOINT"] };
    const feed = { id: "feed", type: "http-feed", url: "https://127.0.0.1:" + port + "/feed", authorization_env: "GARDEN_FEED" };
    const configure = () => b.save({ connectors: { plugins: [files, processPlugin, feed] } });
    const run = (id, variables = {}, status = 0) => b.run(["connector", "run", "--id", id], variables, status);
    configure();
    const catalog = await b.run(["connector", "list"]);
    assert.deepEqual(catalog.connectors.map(item => item.type), ["directory", "process-v1", "http-feed"]);
    assert.ok(catalog.connectors.every(item => item.supported && item.checkpointed));
    const oversized = await run("inbox", {}, 1);
    assert.equal(oversized.errors.length, 2);
    files.max_file_bytes = 1024;
    files.max_files = 1;
    configure();
    const start = await run("inbox");
    assert.ok(start.has_more && start.inserted === 1);
    const end = await run("inbox");
    assert.ok(!end.has_more && end.inserted === 1);
    assert.equal((await run("inbox")).skipped, 1);
    files.path = b.home;
    configure();
    assert.match((await run("inbox", {}, 1)).error, /Wiki state/);
    files.path = "inbox";
    configure();
    passed("directory connector retries failed files, continues a bounded batch and excludes private state and symlinks",
      { failed_files: 2, recovered_files: 2 });

    const programEnv = phase => ({
      ...readEnv, GARDEN_HIDDEN: "must-not-be-inherited", GARDEN_PHASE: phase,
      BUSINESS_WIKI_PRIVATE_TEST: "must-not-be-inherited",
      BUSINESS_WIKI_CONNECTOR_ID: "unrelated", BUSINESS_WIKI_OSS_CONNECTOR_CHECKPOINT: "unrelated",
    });
    const broken = await run("process", programEnv("fail"), 1);
    assert.equal(broken.inserted, 1);
    assert.equal(broken.errors.length, 1);
    assert.equal(b.store.getState("connector:process:checkpoint"), null);
    processPlugin.max_items = 1;
    configure();
    const partial = await run("process", programEnv("repair"));
    assert.ok(partial.has_more && partial.discovered === 1 && partial.inserted === 0);
    assert.equal(b.store.getState("connector:process:checkpoint"), null);
    const resumed = await run("process", programEnv("repair"));
    assert.equal(resumed.inserted, 1);
    assert.ok(!resumed.has_more && resumed.discovered === 1);
    assert.equal(resumed.errors.length, 0);
    assert.equal((await run("process", programEnv("after"))).discovered, 0);
    writeFileSync(executablePath, program + "\n// New revision\n");
    assert.match((await run("process", programEnv("after"), 1)).error, /hash is not pinned/);
    passed("standalone process connector, pinned executable, restricted environment, SDK aliases and failure recovery",
      { inserted: 2, resumed_partial_output: true, rejected_unpinned_change: true });

    const feedEnv = { ...tls, GARDEN_FEED: auth };
    assert.match((await run("feed", tls, 1)).error, /missing connector authorization/);
    assert.match((await run("feed", { ...tls, GARDEN_FEED: "invalid" }, 1)).error, /HTTP 401/);
    const first = await run("feed", feedEnv, 1);
    assert.equal(first.inserted, 1);
    assert.equal(first.errors.length, 1);
    assert.equal(b.store.getState("connector:feed:checkpoint"), null);
    fail = false;
    assert.equal((await run("feed", feedEnv)).inserted, 1);
    assert.equal((await run("feed", feedEnv)).unchanged, true);
    assert.deepEqual(received, [null, null, '"bundle-one"']);
    edition = "bundle-two";
    feed.max_items = 1;
    configure();
    const pageOne = await run("feed", feedEnv);
    assert.ok(pageOne.has_more && pageOne.inserted === 1);
    const pageTwo = await run("feed", feedEnv);
    assert.ok(!pageTwo.has_more && pageTwo.inserted === 1);
    assert.equal((await run("feed", feedEnv)).unchanged, true);
    assert.deepEqual(received.slice(-3), ['"bundle-one"', null, '"bundle-two"']);
    const prior = b.store.getState("connector:feed:checkpoint");
    edition = "bundle-three";
    feed.max_response_bytes = 16;
    configure();
    assert.match((await run("feed", feedEnv, 1)).error, /response exceeds limit/);
    assert.equal(b.store.getState("connector:feed:checkpoint"), prior);
    passed("HTTPS connector, authorization, bounded reads, retry before ETag, partial batch and 304",
      { inserted: 4, unchanged: 2, failed_batch_retried: true });
  } finally {
    await new Promise(done => http.close(done));
  }
}

try {
  await install();
  await certificate();
  const a = await instance("publisher");
  const b = await instance("receiver");
  const shared = await directories(a, b);
  await remoteExchange(a, b, shared);
  await customRelay(a, b);
  await connectors(b);
  report.completed = new Date().toISOString();
  console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
