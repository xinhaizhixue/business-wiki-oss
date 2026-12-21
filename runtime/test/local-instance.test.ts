import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { Publisher } from "../src/publisher.js";
import { instanceId } from "../src/registry.js";
import { remember } from "../src/sources.js";
import { Store } from "../src/store.js";
import { Worker } from "../src/worker.js";
import { workerReceipt } from "../src/worker-receipt.js";

const bundle = fileURLToPath(new URL("../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs", import.meta.url));
const resources = dirname(dirname(bundle));
const title = "Orchid greenhouse winter schedule";
const rule = "In winter, inspect the orchid greenhouse daily.";
const slug = "orchid-greenhouse";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wiki-local-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "garden");
  mkdirSync(workspace, { mode: 0o700 });
  const home = String(initializeWorkspace(workspace, { rootsMode: "none", name: "Garden" }).brain_home);
  const config = loadConfig(home);
  const id = instanceId(config);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const registry = join(root, "instances.json");
  writeFileSync(registry, JSON.stringify({ version: 1, instances: [{
    instance_id: id, workspace_id: "garden", active: true,
    brain_home: config._brain_home, workspace_root: config._workspace_root,
  }] }), { mode: 0o600 });
  const env = {
    HOME: root, PATH: process.env.PATH, BUSINESS_WIKI_OSS_REGISTRY: registry,
    BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: resources, BUSINESS_WIKI_OSS_MACHINE_HOME: join(root, "machine"),
    BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0",
  };
  const guard = join(root, "deny-network.mjs");
  // The negative tests must abort before a lookup or transfer. Record an attempt
  // even if the caller would catch the error and proceed offline.
  writeFileSync(guard, [
    'import { Socket } from "node:net";',
    'import { writeFileSync } from "node:fs";',
    'function deny() { writeFileSync(new URL("./attempt", import.meta.url), "1"); throw new Error("unexpected network access"); }',
    'Socket.prototype.connect = deny;',
    'globalThis.fetch = deny;',
  ].join("\n"));
  function run(args: string[], input = "", extraEnv: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, ["--no-warnings", "--import", pathToFileURL(guard).href, bundle, ...args], {
      encoding: "utf8", cwd: workspace, env: { ...env, ...extraEnv }, input, timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(existsSync(join(root, "attempt")), false, "unexpected socket or fetch request");
    return result;
  }
  function mcp(requests: object[], writes = false) {
    const input = requests.map((r, i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...r })).join("\n") + "\n";
    const result = run(["--brain-home", home, "mcp", ...(writes ? ["--allow-writes"] : [])], input);
    assert.equal(result.status, 0, result.stderr);
    const replies = result.stdout.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(replies.map(reply => reply.id), requests.map((_, i) => i + 1));
    return replies;
  }
  function publish() {
    const { source_id } = remember(config, store, rule, title);
    const ref = { source_id, locator: "garden:1" };
    new Publisher(config, store).publish({
      decision: "publish", risk: "low", reason: "Greenhouse schedule", issues: [], pages: [{
        slug, page_type: "reference", title, aliases: [], summary: rule, body: rule, tags: [], links: [],
        memory_scope: "workspace", retention: "durable", retention_until: "", validity_scope: "Winter",
        status: "verified", confidence: 0.9, sources: [ref],
        claims: [{ text: rule, status: "verified", confidence: 0.9, evidence: [ref] }],
      }],
    }, "Garden");
    return source_id;
  }
  return { workspace, home, config, id, store, run, env, mcp, publish };
}

/** Compare the full tree, including write times and link targets. Never follow links. */
function snapshot(root: string) {
  const digest = createHash("sha256");
  const visit = (path: string) => {
    const meta = lstatSync(path);
    digest.update(JSON.stringify([path, meta.mode, meta.ino, meta.mtimeMs]));
    if (meta.isSymbolicLink()) digest.update(readlinkSync(path));
    else if (meta.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
    else digest.update(readFileSync(path));
  };
  visit(root);
  return digest.digest("hex");
}

test("a binding, incomplete transfer or orphaned file protects the entire workspace before init, load or worker activity", async t => {
  const { home, workspace, config, store } = fixture(t);
  const worker = new Worker(config, store);
  mkdirSync(join(workspace, ".git"));
  const target = { connection: "garden", library: "kb-" + "a".repeat(32) };
  for (const value of [{ personal: target }, { contribution: target }, { reads: [target] }, "broken"]) {
    const path = join(home, "remote-bindings.json");
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
    const before = snapshot(workspace);
    assert.throws(() => initializeWorkspace(workspace, { name: "Do not rename" }), /remotely bound/);
    assert.throws(() => loadConfig(home), /remotely bound/);
    await assert.rejects(worker.runOnce(), /remotely bound/);
    assert.equal(snapshot(workspace), before);
    rmSync(path);
  }
  for (const dir of ["remote-outbox", "remote-files"]) {
    const path = join(home, "state", dir);
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(path, "a".repeat(64) + (dir === "remote-files" ? ".bin" : ".json")), "incomplete", { mode: 0o600 });
    const before = snapshot(workspace);
    assert.throws(() => loadConfig(home), /pending transfers/);
    assert.throws(() => initializeWorkspace(workspace), /pending transfers/);
    await assert.rejects(worker.runOnce(), /pending transfers/);
    assert.equal(snapshot(workspace), before);
    rmSync(path, { recursive: true });
  }
  symlinkSync("missing", join(home, "remote-bindings.json"));
  assert.throws(() => loadConfig(home), /remotely bound/);
});

test("installed CLI, Hook, MCP and worker reject inherited transfers without a local fallback or network access", t => {
  const { home, workspace, run } = fixture(t);
  const outbox = join(home, "state", "remote-outbox");
  mkdirSync(outbox, { mode: 0o700 });
  writeFileSync(join(outbox, "b".repeat(64) + ".json"), JSON.stringify({ action: "remember", body: { content: rule } }), { mode: 0o600 });
  const before = snapshot(workspace);
  for (const args of [
    ["--brain-home", home, "work", "--no-health", "--receipt"],
    ["--registered-cwd", workspace, "status"],
    ["remember", rule, "--title", title], ["--brain-home", home, "mcp", "--allow-writes"],
    ["hook", "--event", "UserPromptSubmit", "--agent", "codex"],
    ["init", "--workspace", workspace, "--name", "Do not rename"],
  ]) {
    const result = run(args, JSON.stringify({ cwd: workspace, session_id: "greenhouse", prompt: rule }));
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /pending transfers/);
    assert.equal(result.stdout, "");
    assert.equal(snapshot(workspace), before);
  }
});

test("no hosted commands or routes remain in the build, and stale selectors cannot redirect writes or searches", t => {
  const { home, run, workspace } = fixture(t);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  const commands = help.stdout.split("Commands: ")[1]!.trim().split(", ");
  for (const name of ["federate", "connector", "import-lark-doc", "lark", "collect-lark", "mcp", "work", "remember", "search", "context", "probe-models"]) {
    assert.ok(commands.includes(name), name);
  }
  for (const name of ["team", "login", "logout"]) {
    assert.ok(!commands.includes(name));
    assert.match(run([name]).stderr, /unknown command/);
  }
  const compiled = readFileSync(bundle, "utf8");
  for (const fragment of ["business_wiki_upload", "business_wiki_contribute", "/api/manage/flush", "/auth/device", "team serve", "team.html", "shared-draft.schema.json"]) {
    assert.equal(compiled.includes(fragment), false, fragment);
  }
  const ui = join(resources, "ui");
  const receipt = JSON.parse(readFileSync(join(ui, "ui-build.json"), "utf8"));
  assert.deepEqual(Object.keys(receipt.chunks).sort(), ["app", "docs", "lark-sharing"]);
  for (const name of ["team.js", "team.html", "team.css"]) assert.equal(existsSync(join(ui, name)), false);
  assert.equal(existsSync(join(resources, "schema", "shared-draft.schema.json")), false);
  const before = snapshot(workspace);
  for (const args of [
    ["search", title, "--library", "unavailable"], ["brief", title, "--connection=old"],
    ["context", "page", slug, "--connection"], ["add", "--text", rule, "--library="],
    ["--connection", "old", "remember", rule], ["remember", "--title", title, rule, "--library", "old"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Remote library selection/);
  }
  const request = join(dirname(workspace), "bad-request.json");
  writeFileSync(request, JSON.stringify({ query: title, connection: "old", citations: [] }));
  assert.match(run(["--brain-home", home, "citation", "verify", "--file", request]).stderr, /Remote library selection/);
  assert.equal(snapshot(workspace), before);
  assert.equal(Object.hasOwn(workerReceipt({ health: [] }), "delivery"), false);
});

test("MCP offers seven reads and one opt-in write with per-call consent, keeping local page links and rejecting scoped requests", t => {
  const { mcp, publish, store } = fixture(t);
  const sourceId = publish();
  const list = { method: "tools/list" };
  const call = (name: string, args: object) => ({ method: "tools/call", params: { name: "business_wiki_" + name, arguments: args } });
  const resource = (uri: string) => ({ method: "resources/read", params: { uri } });
  const note = { title: "Summer hours", content: "In summer, review the greenhouse twice a day." };
  const confirmed = { ...note, confirmed: true };
  const reads = ["brief", "get_page", "get_source", "list_source_pages", "search", "value", "verify_citations"];
  const tools = (response: ReturnType<typeof JSON.parse>) => response.result.tools.map((tool: { name: string; inputSchema: { properties: object } }) => {
    assert.ok(!Object.hasOwn(tool.inputSchema.properties, "library") && !Object.hasOwn(tool.inputSchema.properties, "connection"));
    return tool.name;
  }).sort();
  const localUri = "business-wiki-oss://page/" + slug;
  const replies = mcp([
    list, { method: "resources/list" }, resource(localUri), resource("business-wiki://page/" + slug),
    resource("business-wiki-oss://remote/other/page/" + slug),
    call("get_page", { slug }), call("list_source_pages", { source_id: sourceId }),
    call("search", { query: title }), call("brief", { query: title, compact: true }),
    call("remember", confirmed), call("get_source", { source_id: sourceId, connection: "old" }),
    call("get_page", { slug, library: "" }), call("verify_citations", { query: title, connection: null }),
    call("search", { query: title, library: "old" }),
  ]);
  assert.deepEqual(tools(replies[0]), reads.map(name => "business_wiki_" + name));
  assert.ok(replies[1].result.resources.some((r: { uri: string }) => r.uri === localUri));
  for (const index of [2, 3]) assert.equal(JSON.parse(replies[index].result.contents[0].text).title, title);
  assert.match(replies[4].error.message, /unsupported Business Wiki resource URI/);
  assert.equal(replies[5].result.structuredContent.slug, slug);
  assert.equal(replies[6].result.structuredContent.pages[0].slug, slug);
  for (const index of [7, 8]) assert.match(replies[index].result.content[0].text, /orchid/i);
  assert.match(replies[9].error.message, /--allow-writes/);
  for (const reply of replies.slice(10)) assert.match(reply.error.message, /Remote library selection/);
  const db = store.connect();
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM query_log").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM sources").get()?.n, 1);
    const writes = mcp([
      list, call("remember", note), call("remember", { ...confirmed, library: "old" }),
      call("upload", confirmed), call("contribute", confirmed),
      call("remember", confirmed), call("remember", confirmed),
    ], true);
    assert.deepEqual(tools(writes[0]), [...reads, "remember"].sort().map(name => "business_wiki_" + name));
    assert.match(writes[1].error.message, /confirmed=true/);
    assert.match(writes[2].error.message, /Remote library selection/);
    for (const i of [3, 4]) assert.match(writes[i].error.message, /unknown Business Wiki MCP tool/);
    assert.equal(writes[5].result.structuredContent.inserted, true);
    assert.equal(writes[6].result.structuredContent.inserted, false);
    assert.equal(db.prepare("SELECT count(*) n FROM sources").get()?.n, 2);
  } finally { db.close(); }
});

test("LAN mode fails closed with a damaged credential and leaves it untouched", t => {
  const { run, env } = fixture(t);
  const root = env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, "ui-token");
  for (const content of ["", "\n", "truncated", "?".repeat(43)]) {
    writeFileSync(file, content, { mode: 0o600 });
    const result = run(["ui", "--host", "127.1", "--port", "0"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid Business Wiki UI token file/);
    assert.doesNotMatch(result.stdout, /"ready"/);
    assert.equal(readFileSync(file, "utf8"), content);
  }
  rmSync(file);
  symlinkSync(join(root, "missing"), file);
  assert.match(run(["ui", "--host", "127.1", "--port", "0"]).stderr, /unsafe Business Wiki UI token path/);
  assert.ok(lstatSync(file).isSymbolicLink());
});

test("UI retains local and public sharing entry points and does not accept an unrelated installation cookie or stale library selector", async t => {
  const { env, workspace, home, id } = fixture(t);
  // Numeric loopback alias exercises the token path without listening on the LAN.
  const ui = spawn(process.execPath, ["--no-warnings", bundle, "ui", "--host", "127.1", "--port", "0", "--strict-port"], {
    env, cwd: workspace, stdio: ["ignore", "pipe", "pipe"],
  });
  const finished = once(ui, "close");
  const lines = createInterface({ input: ui.stdout });
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(15_000) });
    const ready = JSON.parse(line);
    assert.equal(ready.auth, "token");
    const base = new URL(ready.url);
    assert.equal(base.hostname, "127.0.0.1");
    const path = (name: string) => new URL(name, base);
    const instances = path("/api/instances");
    assert.equal((await fetch(instances)).status, 401);
    assert.equal((await fetch(instances, { headers: { cookie: "business_wiki_ui_token=" + base.searchParams.get("t") } })).status, 401);
    assert.equal((await fetch(path("/lark-sharing.html"))).status, 200);
    const index = await fetch(base);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /manageLarkSharing/);
    const cookie = index.headers.get("set-cookie")!.split(";")[0]!;
    assert.match(cookie, /^business_wiki_oss_ui_token=/);
    const get = (name: string) => fetch(path(name), { headers: { cookie } });
    const list = await (await get("/api/instances")).json() as { selected_instance_id: string; csrf_token: string };
    assert.equal(list.selected_instance_id, id);
    for (const missing of ["/team.html", "/team.js", "/team.css"]) assert.equal((await get(missing)).status, 404);
    const overview = await (await get("/api/overview")).json() as {write_target: string};
    const write = (overrides: Record<string, string>) => fetch(path("/api/manage/agent/provider?workspace=" + id), {
      method: "POST", headers: { cookie, "x-business-wiki-oss-csrf": list.csrf_token,
        "x-business-wiki-oss-target": overview.write_target, ...overrides },
      body: JSON.stringify({ provider: "claude" }),
    });
    const configPath = join(home, "config.json");
    const previousConfig = readFileSync(configPath, "utf8");
    assert.equal((await write({ "x-business-wiki-oss-target": "previous-workspace" })).status, 409);
    assert.equal((await write({ origin: "https://other.example" })).status, 403);
    assert.equal((await write({ origin: "null" })).status, 403);
    assert.equal((await write({ "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal(readFileSync(configPath, "utf8"), previousConfig);
    const rejected = await fetch(path("/api/manage/flush?workspace=" + id), {
      method: "POST", headers: { cookie, "x-business-wiki-oss-csrf": list.csrf_token, "x-business-wiki-oss-target": overview.write_target }, body: "{}",
    });
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /API endpoint not found/);
    for (const name of ["/api/manage", "/api/health"]) {
      const result = await get(name);
      assert.equal(result.status, 200);
      assert.equal(Object.hasOwn(await result.json() as object, "outbox"), false);
    }
    const search = await get("/api/search?q=garden");
    assert.equal(search.status, 200);
    const body = await search.json() as { local: boolean };
    assert.ok(body.local && !Object.hasOwn(body, "remote"));
    for (const blocked of ["/api/search?q=garden&library=", "/api/page/garden?connection=old"]) {
      const result = await get(blocked);
      assert.equal(result.status, 400);
      assert.match(await result.text(), /Remote library selection/);
    }
    writeFileSync(join(home, "remote-bindings.json"), "{}", { mode: 0o600 });
    const before = snapshot(workspace);
    const held = await get("/api/overview?workspace=" + id);
    assert.equal(held.status, 400);
    assert.match(await held.text(), /remotely bound/);
    assert.equal(snapshot(workspace), before);
  } finally {
    lines.close();
    ui.kill("SIGTERM");
    await finished;
  }
});

test("explicit UI for an initialized home is session-only and cannot use another registered workspace", async t => {
  const { env, workspace, home, id, store, run } = fixture(t);
  const second = join(dirname(workspace), "annex");
  mkdirSync(second, { mode: 0o700 });
  const other = loadConfig(String(initializeWorkspace(second, { rootsMode: "none", name: "Annex" }).brain_home));
  const otherId = instanceId(other);
  const registered = {
    instance_id: otherId, workspace_id: "annex", active: true,
    brain_home: other._brain_home, workspace_root: other._workspace_root,
  };
  const registry = env.BUSINESS_WIKI_OSS_REGISTRY;
  const writeRegistry = (entries: object[]) => writeFileSync(registry,
    JSON.stringify({ version: 1, instances: entries }), { mode: 0o600 });
  const command = ["--brain-home", home, "ui", "--host", "127.0.0.1", "--port", "0", "--strict-port"];
  const target = { ...registered, instance_id: id, workspace_id: "garden", brain_home: home, workspace_root: workspace };
  writeRegistry([{ ...registered, instance_id: id }]);
  assert.match(run(command).stderr, /conflicts with the registered instance/);
  writeRegistry([registered, { ...target, active: false }]);
  assert.match(run(command).stderr, /explicit UI instance is inactive/);
  writeRegistry([registered]);
  for (const query of [["search", rule], ["brief", rule], ["context", "status"]]) {
    const conflict = run(["--brain-home", home, "--registered-cwd", second, ...query, "--no-record"]);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /conflicts with the registered task directory/);
  }
  const registryBefore = snapshot(registry);
  const secondBefore = snapshot(second);
  const currentBefore = snapshot(workspace);
  for (const args of [
    ["remember", rule, "--brain-home", other._brain_home],
    ["--brain-home", other._brain_home, "--brain-home", home, "remember", rule],
    ["--registered-cwd", second, "--brain-home", home, "remember", rule],
    ["--brain-home=" + other._brain_home, "remember", rule],
  ]) {
    const rejected = run(args);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /before the command/);
  }
  assert.equal(snapshot(workspace), currentBefore);
  const ui = spawn(process.execPath, ["--no-warnings", bundle, ...command], {
    env, cwd: second, stdio: ["ignore", "pipe", "pipe"],
  });
  const finished = once(ui, "close");
  const lines = createInterface({ input: ui.stdout });
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(15_000) });
    const ready = JSON.parse(line);
    const base = new URL(ready.url);
    assert.equal(base.searchParams.get("workspace"), id);
    const get = (path: string) => fetch(new URL(path, base));
    const list = await (await get("/api/instances")).json() as {
      instances: { instance_id: string; write_target: string }[];
      selected_instance_id: string; csrf_token: string;
    };
    assert.equal(list.selected_instance_id, id);
    assert.deepEqual(list.instances.map(item => item.instance_id), [id]);
    assert.equal((await get("/api/overview")).status, 200);
    assert.equal((await get("/api/overview?workspace=" + otherId)).status, 404);
    assert.equal((await get("/api/lark/meta?workspace=" + otherId)).status, 404);
    const post = (workspaceId: string, token = list.instances[0]!.write_target) =>
      fetch(new URL("/api/manage/add-text?workspace=" + workspaceId, base), {
        method: "POST",
        headers: { "x-business-wiki-oss-csrf": list.csrf_token, "x-business-wiki-oss-target": token },
        body: JSON.stringify({ text: rule, title }),
      });
    assert.equal((await post(otherId)).status, 404);
    assert.equal((await post(id, "invalid")).status, 409);
    const saved = await post(id);
    assert.equal(saved.status, 200);
    const { source } = await saved.json() as { source: { source_id: string } };
    assert.equal(store.evidenceRecords([source.source_id]).length, 1);
    assert.equal(snapshot(registry), registryBefore);
    assert.equal(snapshot(second), secondBefore);
    assert.equal(existsSync(join(home, "state", "install.json")), false);
    writeRegistry([registered, { ...target, active: false }]);
    assert.equal((await get("/api/overview")).status, 400);
    writeRegistry([registered, target]);
    assert.equal((await get("/api/overview")).status, 200);
    writeRegistry([registered]);
    assert.equal((await get("/api/overview")).status, 404);
  } finally {
    lines.close();
    ui.kill("SIGTERM");
    await finished;
  }
});
