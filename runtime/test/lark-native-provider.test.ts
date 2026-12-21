import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { LarkSharing, type LarkSharingSelection } from "../src/lark-sharing.js";
import { discoverNativeLarkProvider, isSharedAgentSession, isLarkIdentityVariable, nativeDataDirectory, nativeDiscoveryPath, selectNativeApplication } from "../src/lark-native-provider.js";

let directory = "", configDir = "", executable = "", log = "", originalCwd = "";
let manager: LarkSharing;
let savedEnv: NodeJS.ProcessEnv;
const selected: LarkSharingSelection = { "private-chat": false, documents: true, "group-chat": false, meetings: false };
const applications = () => [
  { appId: "cli_alpha", name: "alpha", brand: "feishu", appSecret: { source: "file", id: "application.secret" }, users: [{ userOpenId: "ou_owner", userName: "Owner" }], futureUserToken: "NEVER_COPY_OWNER_TOKEN" },
  { appId: "cli_beta", name: "beta", brand: "feishu", appSecret: { source: "keychain", id: "appsecret:cli_beta" }, users: [{ userOpenId: "ou_owner", userName: "Owner" }] },
];
function saveConfig(path = configDir, currentApp = "beta"): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "config.json"), JSON.stringify({ currentApp, apps: applications() }), { mode: 0o600 });
}
function calls(): Array<Record<string, unknown>> {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(value => JSON.parse(value)) : [];
}

beforeEach(() => {
  savedEnv = { ...process.env }; originalCwd = process.cwd();
  directory = realpathSync(mkdtempSync(join(tmpdir(), "wiki-native-provider-")));
  const workspace = join(directory, "workspace"), home = join(directory, "home"); mkdirSync(workspace); mkdirSync(home);
  process.env.HOME = home; process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(directory, "machine");
  for (const key of Object.keys(process.env)) if (/^(LARKSUITE_CLI_|LARK_CLI_|LARK_APP_|BUSINESS_WIKI_OSS_SHARED_|OPENCLAW_|HERMES_)/.test(key) || key === "LARK_CHANNEL" || key === "FEISHU_USER_ACCESS_TOKEN") delete process.env[key];
  initializeWorkspace(workspace, { rootsMode: "none", agentProvider: "codex" });
  const config = loadConfig(join(workspace, ".business-wiki-oss")); config.connectors = { lark: { enabled: false } };
  configDir = join(home, ".lark-cli"); saveConfig();
  log = join(directory, "native-calls.jsonl"); executable = join(directory, "lark-cli");
  writeFileSync(executable, `#!${process.execPath}
import {readFileSync,writeFileSync,appendFileSync,mkdirSync} from 'node:fs';import {join} from 'node:path';
const args=process.argv.slice(2),base=process.env.LARKSUITE_CLI_CONFIG_DIR||join(process.env.HOME,'.lark-cli');
const ws=process.env.OPENCLAW_HOME?'openclaw':process.env.HERMES_HOME?'hermes':process.env.LARK_CHANNEL==='1'?'lark-channel':'';
const dir=ws?join(base,ws):base,file=join(dir,'config.json');let config;
try{config=JSON.parse(readFileSync(file,'utf8'));}catch{process.stderr.write('private path /secret NEVER_EXPOSE_USERS');process.exit(2);}
const choose=selector=>config.apps.find(a=>a.name===selector)||config.apps.find(a=>a.appId===selector);
const profile=args.includes('--profile')?args[args.indexOf('--profile')+1]:process.env.LARKSUITE_CLI_PROFILE;
const app=(profile||config.currentApp)?choose(profile||config.currentApp):config.apps[0];
appendFileSync(${JSON.stringify(log)},JSON.stringify({args,dir,appId:app?.appId,workspace:ws,profile:process.env.LARKSUITE_CLI_PROFILE??null,data:process.env.LARKSUITE_CLI_DATA_DIR??null})+'\\n');
if(!app){process.stderr.write('invalid selector NEVER_EXPOSE_USERS');process.exit(2);}
const out=x=>process.stdout.write(JSON.stringify(x)+'\\n');
if(args[0]==='config'&&args[1]==='show'){out({appId:app.appId,profile:app.name||app.appId,brand:app.brand,users:'Owner (ou_owner)',appSecret:'****'});process.stderr.write('Config file path: '+file+'\\n');}
else if(args[0]==='auth'&&args[1]==='login'&&args.includes('--no-wait')){if(app.users.length)process.exit(9);if(app.strictMode==='bot')process.exit(13);if(process.env.LARKSUITE_CLI_DATA_DIR)mkdirSync(process.env.LARKSUITE_CLI_DATA_DIR,{recursive:true});out({verification_url:app.brand==='lark'?'https://accounts.larksuite.com/fixture':'https://accounts.feishu.cn/fixture',device_code:'fixture',expires_in:600});}
else if(args[0]==='auth'&&args[1]==='login'){app.users=[{userOpenId:'ou_member',userName:'Member'}];writeFileSync(file,JSON.stringify(config),{mode:0o600});out({ok:true});}
else if(args[0]==='auth'&&args[1]==='status'){const u=app.users[0];out({appId:app.appId,identity:'user',verified:!!u,identities:{user:{openId:u?.userOpenId,userName:u?.userName,status:u?'ready':'missing',available:!!u,verified:!!u}}});}
else if(args[0]==='auth'&&args[1]==='qrcode'){writeFileSync('authorization.png',Buffer.from([137,80,78,71,13,10,26,10]));out({ok:true});}
else process.exit(3);
`, { mode: 0o700 });
  config.lark_collector = { lark_cli_executable: executable };
  manager = new LarkSharing(config); process.chdir(directory);
});
afterEach(() => {
  manager.close(); process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv); rmSync(directory, { recursive: true, force: true });
});

test("native current application is discovered without a Wiki binding, OAuth, token reads or state writes", () => {
  const meta = manager.providerMetadata();
  assert.equal(meta.configured, true); assert.equal(meta.application_id, "cli_beta"); assert.equal(meta.provider_source, "native-current");
  assert.equal(existsSync(manager.statePath), false);
  assert.equal(existsSync(join(process.env.HOME!, ".local", "share")), false);
  assert(calls().every(call => JSON.stringify(call.args) === JSON.stringify(["config", "show"])));
  assert(!JSON.stringify(meta).includes("Owner")); assert(!JSON.stringify(meta).includes("appSecret")); assert(!JSON.stringify(meta).includes(directory));
});

test("explicit connection pins the native selected application and seeds application fields only", async () => {
  saveConfig(configDir, "alpha");
  const first = await manager.begin(selected);
  const state = JSON.parse(readFileSync(manager.statePath, "utf8"));
  assert.equal(state.provider.app_id, "cli_alpha"); assert.equal(state.legacy_identity, undefined); assert.deepEqual(state.accounts, []);
  assert.equal((manager.config.connectors as Record<string, {enabled:boolean}>).lark!.enabled, false);
  const seeded = JSON.parse(readFileSync(join(manager.root, "requests", String(first.result.request_id), "config", "config.json"), "utf8")).apps[0];
  assert.deepEqual(seeded.users, []); assert.equal(seeded.futureUserToken, undefined);
  assert.equal(seeded.appSecret.id, join(directory, "application.secret"));
  saveConfig(configDir, "beta"); process.env.LARKSUITE_CLI_PROFILE = "beta";
  assert.equal(manager.providerMetadata().application_id, "cli_alpha");
  const second = await manager.begin(selected);
  const secondConfig = JSON.parse(readFileSync(join(manager.root, "requests", String(second.result.request_id), "config", "config.json"), "utf8"));
  assert.equal(secondConfig.apps[0].appId, "cli_alpha");
  const original = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")); assert.equal(original.apps[0].users[0].userOpenId, "ou_owner");
});

test("native profile and workspace selection are discovered then cleared from member execution", async () => {
  const override = join(directory, "override"); saveConfig(join(override, "hermes"), "alpha");
  process.env.LARKSUITE_CLI_CONFIG_DIR = override; process.env.HERMES_HOME = "fixture-hermes"; process.env.LARKSUITE_CLI_PROFILE = "beta";
  process.env.LARKSUITE_CLI_DATA_DIR = join(directory, "future-data", "nested");
  const provider = discoverNativeLarkProvider(manager.config);
  assert.deepEqual(calls().at(-1)?.args, ["config", "show", "--profile", "beta"]);
  assert.equal(provider.app_id, "cli_beta"); assert.equal(provider.config_dir, join(override, "hermes"));
  assert.equal(existsSync(process.env.LARKSUITE_CLI_DATA_DIR), false);
  const request = await manager.begin(selected), id = String(request.result.request_id);
  let result = manager.poll(id, request.claim), deadline = Date.now() + 3000;
  while (result.status === "awaiting_user" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 20)); result = manager.poll(id, request.claim); }
  assert.equal(result.status, "ready");
  const account = manager.listAccounts()[0]!; assert.equal(account.app_id, "cli_beta"); assert.equal(account.open_id, "ou_member");
  assert.equal(account.data_dir, provider.data_dir);
  const auth = calls().filter(call => (call.args as string[])[0] === "auth");
  assert(auth.every(call => call.workspace === "" && call.profile === null));
  process.env.LARKSUITE_CLI_CONFIG_DIR = configDir; process.env.LARKSUITE_CLI_DATA_DIR = join(directory, "different-data"); process.env.LARKSUITE_CLI_PROFILE = "alpha";
  const execution = manager.executions()[0]!;
  assert.equal(execution.app_id, "cli_beta"); assert.equal(execution.environment.LARKSUITE_CLI_DATA_DIR, provider.data_dir); assert.equal(execution.environment.HERMES_HOME, undefined);
  manager.verifyExecution(execution);
});

test("a prior metadata read cannot override a later explicit setup and invalid explicit configuration never falls back", async () => {
  assert.equal(manager.providerMetadata().application_id, "cli_beta");
  await manager.setup({ executable, config_dir: configDir, profile: "alpha" });
  const stateBefore = readFileSync(manager.statePath, "utf8");
  process.env.LARKSUITE_CLI_PROFILE = "beta";
  assert.equal(manager.providerMetadata().application_id, "cli_alpha");
  assert.equal(readFileSync(manager.statePath, "utf8"), stateBefore);
  const source = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")); source.apps = source.apps.filter((app: {name:string}) => app.name !== "alpha");
  writeFileSync(join(configDir, "config.json"), JSON.stringify(source), { mode: 0o600 });
  assert.equal(manager.providerMetadata().configured, false);
  await assert.rejects(() => manager.begin(selected));
});

test("host and legacy verification explicitly select their bound app instead of the persisted native default", async () => {
  saveConfig(configDir, "alpha"); process.env.LARKSUITE_CLI_PROFILE = "beta";
  await manager.begin(selected);
  assert.equal(manager.verifyHostAccount(), null);
  const host = calls().filter(call => (call.args as string[])[1] === "status").at(-1)!;
  assert.equal(host.appId, "cli_beta"); assert.deepEqual((host.args as string[]).slice(-2), ["--profile", "beta"]);
  manager.config.connectors = { lark: { enabled: true } };
  await manager.setup({ executable, config_dir: configDir, profile: "beta" }, { legacyAccount: true });
  process.env.LARKSUITE_CLI_PROFILE = "alpha";
  const execution = manager.legacyExecution()!; assert.equal(execution.app_id, "cli_beta"); assert.equal(execution.profile, "beta");
  manager.verifyExecution(execution);
  assert.equal(calls().filter(call => (call.args as string[])[1] === "status").at(-1)!.appId, "cli_beta");
});

test("relative native configuration paths are resolved against the same native command cwd", () => {
  saveConfig(join(directory, "relative"), "alpha"); process.env.LARKSUITE_CLI_CONFIG_DIR = "relative";
  assert.equal(discoverNativeLarkProvider(manager.config).config_dir, join(directory, "relative"));
});

test("a bot-default application seeds an isolated user-only OAuth context without changing its source policy", async () => {
  const path = join(configDir, "config.json"), source = JSON.parse(readFileSync(path, "utf8"));
  source.apps[1].defaultAs = "bot"; source.apps[1].strictMode = "bot";
  writeFileSync(path, JSON.stringify(source), { mode: 0o600 }); const before = readFileSync(path, "utf8");
  const request = await manager.begin(selected);
  const app = JSON.parse(readFileSync(join(manager.root, "requests", String(request.result.request_id), "config", "config.json"), "utf8")).apps[0];
  assert.equal(app.defaultAs, "user"); assert.equal(app.strictMode, "user"); assert.deepEqual(app.users, []);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("missing configuration and invalid native selection fail safely without OAuth or provider state", async () => {
  process.env.LARKSUITE_CLI_PROFILE = "missing";
  let meta = manager.providerMetadata(); assert.equal(meta.configured, false); assert(!JSON.stringify(meta).includes("NEVER_EXPOSE"));
  await assert.rejects(() => manager.begin(selected), /原生 Lark CLI/);
  assert.equal(existsSync(manager.statePath), false);
  delete process.env.LARKSUITE_CLI_PROFILE; rmSync(join(configDir, "config.json"));
  meta = manager.providerMetadata(); assert.equal(meta.configured, false); assert(!JSON.stringify(meta).includes("/secret"));
  assert(calls().every(call => (call.args as string[])[0] === "config"));
});

test("native selection preserves name priority, currentApp and first-app behavior without a multi-app gate", () => {
  const apps = [{ appId: "cli_target", name: "one" }, { appId: "cli_other", name: "cli_target" }];
  assert.equal(selectNativeApplication({ apps }, "cli_target")?.appId, "cli_other");
  assert.equal(selectNativeApplication({ apps }, "cli_target", "cli_target")?.appId, "cli_target");
  assert.equal(selectNativeApplication({ apps })?.appId, "cli_target");
  assert.equal(selectNativeApplication({ apps, currentApp: "missing" }), undefined);
});

test("data paths match native fallback without converting file or file-child errors into another credential root", () => {
  const home = process.env.HOME!, missing = join(directory, "not-created", "nested");
  assert.equal(nativeDataDirectory({ LARKSUITE_CLI_DATA_DIR: missing }, "linux", home), missing); assert(!existsSync(missing));
  assert.equal(nativeDataDirectory({ LARKSUITE_CLI_DATA_DIR: "relative" }, "linux", home), join(home, ".local", "share"));
  const broken = join(directory, "broken"); symlinkSync(join(directory, "absent"), broken);
  assert.equal(nativeDataDirectory({ LARKSUITE_CLI_DATA_DIR: broken }, "linux", home), join(home, ".local", "share"));
  const file = join(directory, "file"); writeFileSync(file, "fixture");
  assert.equal(nativeDataDirectory({ LARKSUITE_CLI_DATA_DIR: file }, "linux", home), file);
  assert.equal(nativeDataDirectory({ LARKSUITE_CLI_DATA_DIR: join(file, "child") }, "linux", home), join(file, "child"));
  assert.equal(nativeDataDirectory({ LARKSUITE_CLI_DATA_DIR: missing }, "darwin", home), undefined);
});

test("implicit PATH discovery ignores relative, workspace and symlinked project shadows", () => {
  const projectBin = join(manager.config._workspace_root, "bin"), external = join(directory, "external-bin"), safe = join(directory, "safe-bin");
  mkdirSync(projectBin); mkdirSync(external); mkdirSync(safe);
  const shadow = join(projectBin, "fixture-lark-cli"); writeFileSync(shadow, "#!/bin/sh\nexit 91\n", { mode: 0o700 });
  symlinkSync(shadow, join(external, "fixture-lark-cli")); symlinkSync(executable, join(safe, "fixture-lark-cli"));
  manager.config.lark_collector = { lark_cli_executable: "fixture-lark-cli" }; process.env.PATH = `:${projectBin}:relative:${external}:${safe}`;
  const path = nativeDiscoveryPath(manager.config); assert(path.startsWith(dirname(process.execPath))); assert(!path.includes(projectBin)); assert(!path.includes("relative"));
  assert.equal(discoverNativeLarkProvider(manager.config).executable, join(safe, "fixture-lark-cli"));
});

test("shared session hints block native reads without treating a regular shell, Agent or CI as a member", async () => {
  for (const key of ["BUSINESS_WIKI_OSS_SHARED_HOST", "BUSINESS_WIKI_OSS_SHARED_SESSION_ID", "BUSINESS_WIKI_OSS_SHARED_LARK_APP_ID",
    "CHATBOT_SESSION_ID", "ASSISTANT_BRIDGE_LARK_APP_ID", "GATEWAY_SESSION_ID", "BOTROUTER_SESSION_ID"]) {
    process.env[key] = "synthetic";
    assert.equal(isSharedAgentSession(), true, key);
    assert.throws(() => discoverNativeLarkProvider(manager.config), /共享 Agent/);
    assert.equal(manager.providerMetadata().provider_error, "shared-agent");
    await assert.rejects(manager.begin(selected), /共享 Agent/);
    await assert.rejects(manager.initialAccountStatus(), /trusted host/);
    assert.throws(() => manager.verifyHostAccount(), /sharing management link/);
    delete process.env[key];
  }
  assert.equal(calls().length, 0);
  assert.equal(isSharedAgentSession({ CI: "true", TERM_SESSION_ID: "terminal", CODEX_SESSION_ID: "local", CLAUDE_SESSION_ID: "local", XDG_SESSION_ID: "seat" }), false);
  for (const key of ["LARK_USER_ACCESS_TOKEN", "FEISHU_USER_ACCESS_TOKEN", "CHATBOT_TOKEN", "APP_BRIDGE_ACCOUNT", "LARKSUITE_CLI_PROFILE"]) {
    assert.equal(isLarkIdentityVariable(key), true);
  }
  assert.equal(isLarkIdentityVariable("PATH"), false);
});

test("a selected international profile stays pinned without enrolling its host or borrowing an existing user's grant", async () => {
  const path = join(configDir, "config.json"), original = JSON.parse(readFileSync(path, "utf8"));
  original.apps[1].brand = "lark";
  writeFileSync(path, JSON.stringify(original), { mode: 0o600 });
  const request = await manager.begin(selected);
  const cfgPath = join(manager.root, "requests", String(request.result.request_id), "config", "config.json");
  const seeded = JSON.parse(readFileSync(cfgPath, "utf8")).apps[0];
  assert.equal(seeded.brand, "lark");
  assert.deepEqual(seeded.users, []);
  assert.equal(request.result.authorization_url, "https://accounts.larksuite.com/fixture");
  assert.equal(manager.usesLegacyCollector(), false);
  manager.config.connectors = { lark: { enabled: true } };
  assert.equal(manager.usesLegacyCollector(), false, "enabling collection cannot widen guest consent to the host");
  assert.deepEqual(manager.executions(), []);
  original.apps[1].brand = "feishu";
  writeFileSync(path, JSON.stringify(original), { mode: 0o600 });
  assert.equal(manager.providerMetadata().configured, false);
  await assert.rejects(manager.begin(selected), /原生 Lark CLI/);
  assert.equal(await manager.cancelPending(String(request.result.request_id), request.claim), true);
  assert.equal(existsSync(cfgPath), false);
});

test("a pinned application ID never silently selects another profile with the same ID", () => {
  const apps = [{ appId: "cli_same", name: "first" }, { appId: "cli_same", name: "second" }];
  assert.equal(selectNativeApplication({ apps }, "second", "cli_same")?.name, "second");
  assert.equal(selectNativeApplication({ apps }, "retired", "cli_same"), undefined);
  assert.equal(selectNativeApplication({ apps }, undefined, "cli_same"), undefined);
});
