import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { LarkSharing, LARK_SHARE_KINDS, type LarkSharingAccount, type LarkSharingSelection } from "../src/lark-sharing.js";
import { collectLark, collectLarkAll } from "../src/lark.js";
import { ExclusiveLease } from "../src/lease.js";
import { Store } from "../src/store.js";
import { sha256 } from "../src/util.js";

let directory = "", workspace = "", source = "", data = "", executable = "", control = "", calls = "";
let manager: LarkSharing;
let saved: NodeJS.ProcessEnv;
const selected = (kinds: readonly string[]): LarkSharingSelection => Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, kinds.includes(kind)])) as LarkSharingSelection;
const changedKeys = (key: string): boolean => key === "BUSINESS_WIKI_OSS_MACHINE_HOME" || key.startsWith("LARKSUITE_CLI_") || key.startsWith("BUSINESS_WIKI_OSS_SHARED_");
const setControl = (value: Record<string, unknown>): void => writeFileSync(control, JSON.stringify(value));
const nativeCalls = (): Array<{ args: string[]; cwd: string; config: string; data?: string }> => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];

beforeEach(() => {
  saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (changedKeys(key)) delete process.env[key];
  directory = realpathSync(mkdtempSync(join(tmpdir(), "wiki-initial-account-"))); workspace = join(directory, "workspace");
  source = join(workspace, ".lark-cli"); data = join(directory, "native-data");
  mkdirSync(source, { recursive: true, mode: 0o700 }); mkdirSync(data, { mode: 0o700 });
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(directory, "machine");
  initializeWorkspace(workspace, { rootsMode: "none", agentProvider: "codex", enableLark: true });
  const config = loadConfig(join(workspace, ".business-wiki-oss"));
  control = join(directory, "control.json"); calls = join(directory, "calls.jsonl"); setControl({});
  writeFileSync(join(source, "config.json"), JSON.stringify({ currentApp: "initial", apps: [
    { name: "other", appId: "cli_other", appSecret: { source: "file", id: "./other.secret" }, brand: "feishu", users: [{ userOpenId: "ou_other", userName: "Other" }] },
    { name: "initial", appId: "cli_initial", appSecret: { source: "file", id: "./native.secret" }, brand: "feishu", users: [{ userOpenId: "ou_initial", userName: "Initial Owner" }] },
  ] }), { mode: 0o600 });
  writeFileSync(join(workspace, "native.secret"), "native-secret-must-not-be-copied", { mode: 0o600 });
  executable = join(directory, "lark-cli");
  writeFileSync(executable, `#!${process.execPath}
import {readFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2),cwd=process.cwd(),root=process.env.LARKSUITE_CLI_CONFIG_DIR||join(cwd,'.lark-cli');
const config=JSON.parse(readFileSync(join(root,'config.json'),'utf8')),control=JSON.parse(readFileSync(${JSON.stringify(control)},'utf8'));
appendFileSync(${JSON.stringify(calls)},JSON.stringify({args,cwd,config:root,data:process.env.LARKSUITE_CLI_DATA_DIR})+'\\n');
const profile=args.includes('--profile')?args[args.indexOf('--profile')+1]:process.env.LARKSUITE_CLI_PROFILE||config.currentApp;
const app=config.apps.find(a=>a.name===profile)||config.apps.find(a=>a.appId===profile)||config.apps[0];
const out=v=>process.stdout.write(JSON.stringify(v)+'\\n');
if(args[0]==='config'&&args[1]==='show'){process.stderr.write('Config file path: '+join(root,'config.json')+'\\n');out({appId:app.appId,profile:app.name});}
else if(args[0]==='auth'&&args[1]==='status'){
 if(control.require_file)readFileSync(app.appSecret.id);
 const user=app.users[0];out({appId:control.app_id||app.appId,identity:'user',verified:!control.fail,identities:{user:{openId:control.open_id||user?.userOpenId,userName:user?.userName,status:control.fail?'expired':user?'ready':'missing',available:!!user&&!control.fail,verified:!!user&&!control.fail,tokenStatus:'valid',scope:'contact:user.base:readonly'}}});
}else if(args[0]==='drive'&&args[1]==='+search')out({ok:true,data:{files:[]}});
else {out({ok:false});process.exitCode=2;}
`, { mode: 0o700 });
  config.lark_collector = { ...(config.lark_collector as Record<string, unknown>), lark_cli_executable: executable };
  manager = new LarkSharing(config);
});

afterEach(() => {
  manager.close();
  for (const key of Object.keys(process.env)) if (changedKeys(key)) delete process.env[key];
  for (const [key, value] of Object.entries(saved)) if (changedKeys(key) && value !== undefined) process.env[key] = value;
  rmSync(directory, { recursive: true, force: true });
});

test("initial preview uses the collector cwd and leaves native grant and Wiki state untouched", async () => {
  setControl({ require_file: true });
  const original = readFileSync(join(source, "config.json"), "utf8"), status = await manager.initialAccountStatus();
  assert.equal(status.status, "available"); assert.equal(status.registered, false);
  assert.equal(status.management_authority, "host-initial-account"); assert.equal(status.authorization_started, false);
  assert.equal((status.account as Record<string, unknown>).name, "Initial Owner");
  assert.deepEqual((status.account as Record<string, unknown>).sharing, selected(LARK_SHARE_KINDS));
  assert.equal(existsSync(manager.root), false);
  assert.equal(readFileSync(join(source, "config.json"), "utf8"), original);
  assert(nativeCalls().every(call => call.cwd === workspace));
  assert(!JSON.stringify(status).includes(source)); assert(!JSON.stringify(status).includes("native-secret"));
  assert(nativeCalls().every(call => !call.args.includes("login")));
});

test("adoption preserves original native paths, scopes, namespace and checkpoint progress", async () => {
  await manager.setup({ executable, config_dir: source, data_dir: data, profile: "initial" }, { legacyAccount: true });
  const original = readFileSync(join(source, "config.json"), "utf8");
  const store = new Store(manager.config, { readOnly: false }); store.initialize();
  let database = store.connect();
  try { database.prepare("INSERT INTO collector_checkpoints(provider,stream,discovered_through,status,updated_at) VALUES('lark','docs.opened','2026-01-01T00:00:00Z','idle','2026-01-01T00:00:00Z')").run(); } finally { database.close(); }
  const account = await manager.adoptInitialAccount();
  assert.equal(account.config_dir, source); assert.equal(account.data_dir, data); assert.equal(account.profile, "initial"); assert.equal(account.config_cwd, workspace);
  assert.equal(account.legacy, true); assert.equal(account.consent_version, 0);
  assert.equal(manager.usesLegacyCollector(), false); assert.equal(manager.executions()[0]!.provider_namespace, "");
  assert.equal(manager.executions()[0]!.profile, "initial"); assert.equal(manager.executions()[0]!.cwd, workspace);
  assert.equal(existsSync(join(manager.root, "accounts")), false); assert.equal(existsSync(join(manager.root, "requests")), false);
  database = store.connect(); try { assert.equal((database.prepare("SELECT discovered_through FROM collector_checkpoints WHERE provider='lark'").get() as { discovered_through: string }).discovered_through, "2026-01-01T00:00:00Z"); } finally { database.close(); }
  const adopted = readFileSync(manager.statePath, "utf8"); await manager.adoptInitialAccount(); assert.equal(readFileSync(manager.statePath, "utf8"), adopted);
  assert.equal(readFileSync(join(source, "config.json"), "utf8"), original);
  assert(nativeCalls().every(call => !call.args.includes("login")));
});

test("new disabled libraries start with no selected categories while known legacy intent is retained", async () => {
  manager.config.connectors = { lark: { enabled: false } };
  const status = await manager.initialAccountStatus(); assert.deepEqual((status.account as Record<string, unknown>).sharing, selected([]));
  await manager.setup({ executable, config_dir: source, data_dir: data, profile: "initial" }, { legacyAccount: true });
  const state = JSON.parse(readFileSync(manager.statePath, "utf8")); state.legacy_enabled = true; writeFileSync(manager.statePath, JSON.stringify(state));
  const adopted = await manager.adoptInitialAccount(); assert.deepEqual(adopted.sharing, selected(LARK_SHARE_KINDS));
  assert.equal(((manager.config.connectors as Record<string, unknown>).lark as Record<string, unknown>).enabled, false);
});

test("a later native current-app change cannot switch the initial collector or its relative secret cwd", async () => {
  setControl({ require_file: true });
  const account = await manager.adoptInitialAccount();
  const configPath = join(source, "config.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
  config.currentApp = "other"; writeFileSync(configPath, JSON.stringify(config));
  manager.verifyExecution(manager.executions()[0]!);
  assert.equal(manager.authorization(account.id).verified, true);
  assert.equal(((await manager.initialAccountStatus()).account as Record<string, unknown>).name, "Initial Owner");
  const statusCalls = nativeCalls().filter(call => call.args[0] === "auth");
  assert(statusCalls.every(call => call.args.includes("initial") && call.cwd === workspace));
});

test("a first edit and adoption are atomic and only selected streams can execute", async () => {
  const original = readFileSync(join(source, "config.json"), "utf8");
  await manager.updateInitialAccount("sharing", selected(["documents"]));
  assert.equal(manager.listAccounts().length, 1); assert.deepEqual(manager.executions()[0]!.streams, ["docs.opened"]);
  const store = new Store(manager.config, { readOnly: false }); store.initialize();
  const result = await collectLarkAll(manager.config, store); assert.equal(result.code, 0);
  assert(nativeCalls().some(call => call.args[0] === "drive" && call.args.includes("initial") && call.cwd === workspace));
  assert(!nativeCalls().some(call => call.args[0] === "im" || call.args[0] === "vc"));
  assert.equal(readFileSync(join(source, "config.json"), "utf8"), original);
});

test("pause and disconnect suppress legacy fallback, and initial resume reuses the verified grant", async () => {
  const account = await manager.adoptInitialAccount(), execution = manager.executions()[0]!;
  await manager.updateInitialAccount("pause"); assert.deepEqual(manager.executions(), []); assert.equal(manager.usesLegacyCollector(), false);
  assert.throws(() => manager.assertExecution(execution, "docs.opened"), /consent changed/);
  await manager.updateInitialAccount("disconnect");
  await assert.rejects(manager.update(account.id, "resume"), /reconnect/, "ordinary member semantics do not change");
  setControl({ fail: true }); await assert.rejects(manager.updateInitialAccount("resume"));
  assert.equal(manager.listAccounts()[0]!.connected, false);
  setControl({}); await manager.updateInitialAccount("resume");
  assert.equal(manager.listAccounts()[0]!.connected, true); assert.equal(manager.listAccounts()[0]!.paused, false);
  assert.equal(manager.listAccounts()[0]!.config_dir, source); assert(nativeCalls().every(call => !call.args.includes("login")));
});

test("registered policy stays visible and reducible when its native grant is unavailable", async () => {
  await manager.adoptInitialAccount(); setControl({ fail: true });
  const status = await manager.initialAccountStatus(); assert.equal(status.status, "available"); assert.equal(status.registered, true);
  assert.equal((status.authorization as Record<string, unknown>).verified, false);
  await manager.updateInitialAccount("sharing", selected([])); await manager.updateInitialAccount("pause");
  assert.deepEqual(manager.listAccounts()[0]!.sharing, selected([])); assert.equal(manager.listAccounts()[0]!.paused, true);
});

test("an unbound legacy plan entering after adoption cannot bypass the new sharing choices", async () => {
  await manager.updateInitialAccount("sharing", selected([]));
  const store = new Store(manager.config, { readOnly: false }); store.initialize();
  const callsBefore = nativeCalls().length;
  const stale = await collectLark(manager.config, store);
  assert.equal(stale.result.reason, "legacy-execution-superseded");
  assert.equal(nativeCalls().length, callsBefore);
  assert.deepEqual(manager.executions(), []);
});

test("an existing member with the same identity keeps its independent namespace and prior choices", async () => {
  await manager.setup({ executable, config_dir: source, data_dir: data, profile: "initial" }, { legacyAccount: true });
  const id = sha256("cli_initial:ou_initial").slice(0, 32), unrelatedId = "b".repeat(32);
  const existing: LarkSharingAccount = { id, app_id: "cli_initial", open_id: "ou_initial", name: "Existing Member", config_dir: source, data_dir: data, executable, profile: "initial", sharing: selected(["meetings"]), paused: true, connected: false, connected_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", consent_version: 1, revision: 9 };
  const other = { ...existing, id: unrelatedId, open_id: "ou_other", name: "Other Member" };
  const state = JSON.parse(readFileSync(manager.statePath, "utf8")); state.accounts = [existing, other]; writeFileSync(manager.statePath, JSON.stringify(state));
  const adopted = await manager.adoptInitialAccount(); assert.deepEqual(adopted, existing);
  assert.deepEqual(manager.listAccounts(), [existing, other]); assert.equal(manager.usesLegacyCollector(), false);
  await manager.updateInitialAccount("resume"); assert.equal(manager.executions()[0]!.provider_namespace, id);
  assert.deepEqual(manager.listAccounts().find(account => account.id === unrelatedId), other);
});

test("missing users, wrong apps and pinned identity drift never register a replacement", async () => {
  await manager.setup({ executable, config_dir: source, data_dir: data, profile: "initial" }, { legacyAccount: true });
  const original = readFileSync(manager.statePath, "utf8");
  for (const failure of [{ fail: true }, { app_id: "cli_other" }, { open_id: "ou_drift" }]) {
    setControl(failure); assert.equal((await manager.initialAccountStatus()).status, "unavailable");
    await assert.rejects(manager.adoptInitialAccount()); assert.equal(readFileSync(manager.statePath, "utf8"), original);
  }
  setControl({}); const configPath = join(source, "config.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
  config.apps.find((app: { name: string }) => app.name === "initial").users = [];
  writeFileSync(configPath, JSON.stringify(config));
  await assert.rejects(manager.adoptInitialAccount()); assert.equal(readFileSync(manager.statePath, "utf8"), original);
  assert(nativeCalls().every(call => !call.args.includes("login")));
});

test("migration refuses an in-flight legacy collector and all host APIs refuse shared bot contexts", async () => {
  const lease = new ExclusiveLease(join(manager.config._brain_home, "state", "collect-lark.lock"), "fixture collector"); lease.acquire();
  try { await assert.rejects(manager.updateInitialAccount("sharing", selected(["documents"])), /active/); assert.equal(existsSync(manager.statePath), false); assert.equal(nativeCalls().length, 0); }
  finally { lease.release(); }
  await manager.setup({ executable, config_dir: source, data_dir: data, profile: "initial" }, { legacyAccount: true });
  process.env.BUSINESS_WIKI_OSS_SHARED_SESSION_ID = "shared-caller";
  await assert.rejects(manager.initialAccountStatus(), /trusted host/);
  await assert.rejects(manager.adoptInitialAccount(), /trusted host/);
  await assert.rejects(manager.updateInitialAccount("pause"), /trusted host/);
});
