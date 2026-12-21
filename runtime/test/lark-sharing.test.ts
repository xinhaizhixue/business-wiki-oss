import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { LarkSharing, LARK_SHARE_KINDS, sharingScopes, sharingSelection, type LarkSharingSelection } from "../src/lark-sharing.js";
import { ExclusiveLease } from "../src/lease.js";
import { collectLark, collectLarkAll, collectorPlan, hasLarkCollectors, larkAccountConfig, setLarkEnabled } from "../src/lark.js";
import { Store } from "../src/store.js";
import { registerInstance } from "../src/registry.js";
import { LarkNativeError } from "../src/lark-diagnostics.js";
import { requestLarkOnboarding } from "../src/lark-onboarding-client.js";

let directory = "", source = "", data = "", executable = "";
let manager: LarkSharing;
let savedMachineHome: string | undefined;
const selected = (kinds: string[]): LarkSharingSelection => Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, kinds.includes(kind)])) as LarkSharingSelection;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "business-wiki-oss-lark-sharing-"));
  savedMachineHome = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(directory, "machine");
  const workspace = join(directory, "workspace"); mkdirSync(workspace);
  initializeWorkspace(workspace, { rootsMode: "none", agentProvider: "codex", enableLark: true });
  const config = loadConfig(join(workspace, ".business-wiki-oss"));
  config.connectors = { lark: { enabled: true } };
  manager = new LarkSharing(config);
  source = join(directory, "native-source"); data = join(directory, "native-data");
  mkdirSync(source, { mode: 0o700 }); mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(source, "config.json"), JSON.stringify({ apps: [{ appId: "cli_fixture", appSecret: { source: "keychain", key: "appsecret_cli_fixture" }, brand: "feishu", users: [{ userOpenId: "ou_owner", userName: "Owner" }] }] }), { mode: 0o600 });
  writeFileSync(join(data, "control.json"), JSON.stringify({ user: "ou_a", name: "Member A" }));
  executable = join(directory, "lark-cli");
  writeFileSync(executable, `#!/usr/bin/env node
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2), root=process.env.LARKSUITE_CLI_CONFIG_DIR, data=process.env.LARKSUITE_CLI_DATA_DIR;
const cfgPath=join(root,'config.json'), config=JSON.parse(readFileSync(cfgPath,'utf8'));
const control=JSON.parse(readFileSync(join(data,'control.json'),'utf8'));
appendFileSync(join(data,'calls.jsonl'),JSON.stringify({args,root})+'\\n');
const out=value=>process.stdout.write(JSON.stringify(value)+'\\n');
if(args[0]==='auth'&&args[1]==='login'&&args.includes('--no-wait')) {
  out({ok:true,data:{verification_url:control.verification_url||(config.apps[0].brand==='lark'?'https://accounts.larksuite.com/cli?flow=fixture':'https://accounts.feishu.cn/cli?flow=fixture'),device_code:'fixture-code',expires_in:control.expires_in??600}});
} else if(args[0]==='auth'&&args[1]==='login'&&args.includes('--device-code')) {
  if(control.login_delay_ms) {process.on('SIGTERM',()=>{});writeFileSync(join(data,'delayed-login-ready'),'ready');await new Promise(resolve=>setTimeout(resolve,control.login_delay_ms));}
  config.apps[0].users=[{userOpenId:control.user,userName:control.name}];
  writeFileSync(cfgPath,JSON.stringify(config),{mode:0o600});out({ok:true});
} else if(args[0]==='auth'&&args[1]==='status') {
  const step=control.status_plan?.shift()??{};
  if(control.status_plan)writeFileSync(join(data,'control.json'),JSON.stringify(control));
  if(step.raw!==undefined) { process.stdout.write(step.raw);process.exit(0); }
  if(step.exit) { process.stderr.write(JSON.stringify({ok:false,error:step.error})+'\\n');process.exit(step.exit); }
  if(step.revoke_path) {const state=JSON.parse(readFileSync(step.revoke_path,'utf8'));state.accounts[0].paused=true;state.accounts[0].revision+=1;writeFileSync(step.revoke_path,JSON.stringify(state));}
  const user=config.apps[0].users[0];const response={brand:config.apps[0].brand,appId:control.wrong_app?'cli_wrong':config.apps[0].appId,identity:'user',verified:true,...step.top,identities:{user:{openId:user?.userOpenId,userName:user?.userName,status:user?'ready':'missing',available:!!user,verified:!!user,tokenStatus:'valid',scope:'contact:user.base:readonly',...step.user}}};
  for(const key of step.omit??[]) { if(key.startsWith('user.'))delete response.identities.user[key.slice(5)];else delete response[key]; }
  out(response);
} else if(args[0]==='auth'&&args[1]==='qrcode') {
  writeFileSync(join(process.cwd(),'authorization.png'),Buffer.from([137,80,78,71,13,10,26,10]));out({ok:true});
} else if(args[0]==='drive'&&args[1]==='+search') {
  if(control.pause_fetch) {
    const state=JSON.parse(readFileSync(control.pause_fetch,'utf8'));
    state.accounts[0].paused=true;state.accounts[0].revision+=1;writeFileSync(control.pause_fetch,JSON.stringify(state));
  }
  out({ok:true,data:{files:[]}});
}
else if(args[0]==='im'&&args[1]==='+chat-list') out({ok:true,data:{items:[],filter:{applied:'exclude_muted'}}});
else out({ok:true,data:{items:[]}});
`, { mode: 0o700 });
  manager.config.lark_collector = { lark_cli_executable: executable };
});

afterEach(() => {
  manager.close();
  if (savedMachineHome === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = savedMachineHome;
  rmSync(directory, { recursive: true, force: true });
});

async function setup(legacyAccount = false): Promise<void> {
  await manager.setup({ executable, config_dir: source, data_dir: data }, { legacyAccount });
}
async function login(user: string, name: string, shares: LarkSharingSelection, purpose: "connect" | "manage" = "connect"): Promise<{ token: string; account: Record<string, unknown> }> {
  writeFileSync(join(data, "control.json"), JSON.stringify({ user, name }));
  const request = await manager.begin(shares, purpose), id = String(request.result.request_id);
  let status = manager.poll(id, request.claim);
  const deadline = Date.now() + 6000;
  while (status.status === "awaiting_user" && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 30)); status = manager.poll(id, request.claim);
  }
  assert.equal(status.status, "ready");
  return manager.claimSession(id, request.claim);
}

function statusPlan(steps: Array<Record<string, unknown>>): void {
  const path = join(data, "control.json"), control = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...control, status_plan: steps }));
  writeFileSync(join(data, "calls.jsonl"), "");
}
function nativeCalls(): Array<{ args: string[]; root: string }> {
  return readFileSync(join(data, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}
const refreshedStatus = { user: { status: "needs_refresh", tokenStatus: "needs_refresh", available: true, verified: true } };

test("application-use entry exposes only the configured provider's public Feishu metadata", async () => {
  assert.deepEqual(manager.applicationUsageEntry(), { application_usage_entry_status: "unavailable" });
  await setup();
  assert.deepEqual(manager.applicationUsageEntry(), { application_id: "cli_fixture", application_brand: "feishu", application_usage_entry_status: "available", application_usage_entry_url: "https://applink.feishu.cn/client/bot/open?appId=cli_fixture" });
  assert.equal(existsSync(join(data, "calls.jsonl")), false, "metadata does not verify an identity or initiate authorization");
  const path = join(source, "config.json"), config = JSON.parse(readFileSync(path, "utf8"));
  config.apps[0].brand = "lark"; writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  assert.equal(manager.applicationUsageEntry().application_usage_entry_status, "unavailable", "brand drift requires an explicit provider selection");
  await setup();
  const international = manager.applicationUsageEntry();
  assert.equal(international.application_brand, "lark");
  assert.equal(international.application_usage_entry_status, "guidance");
  assert.equal(international.application_usage_guide_url, "https://www.larksuite.com/hc/en-US/articles/360048488051-install-and-use-apps");
  assert.equal(international.application_usage_entry_url, undefined);
  assert(!JSON.stringify(international).includes("users")); assert(!JSON.stringify(international).includes("appSecret"));
});

test("explicit retry cancels its browser's pending flow and late native success cannot overwrite new choices", async () => {
  await setup();
  writeFileSync(join(data, "control.json"), JSON.stringify({ user: "ou_a", name: "Member A", login_delay_ms: 800 }));
  const old = await manager.begin(selected(["private-chat"])), oldId = String(old.result.request_id);
  manager.poll(oldId, old.claim);
  const deadline = Date.now() + 3000;
  while (!existsSync(join(data, "delayed-login-ready")) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert(existsSync(join(data, "delayed-login-ready")), "old native child entered delayed completion");
  assert.equal(await manager.cancelPending(oldId, "another-browser"), false);
  assert.equal(await manager.cancelPending(oldId, old.claim), true);
  const newMember = await login("ou_a", "Member A", selected(["documents"]));
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(manager.poll(oldId, old.claim).status, "failed");
  assert.equal(manager.listAccounts().length, 1);
  assert.deepEqual(manager.sessionAccount(newMember.token).sharing, selected(["documents"]));
});

test("a short native authorization lifetime is never extended and invalid lifetimes do not create sessions", async () => {
  await setup();
  const control = (expires_in: number | string): void =>
    writeFileSync(join(data, "control.json"), JSON.stringify({ user: "ou_a", name: "Member A", expires_in }));
  for (const invalid of [0, -2, "unknown"]) {
    control(invalid);
    await assert.rejects(manager.begin(selected(["documents"])), /authorization lifetime/);
  }
  control(10);
  const short = await manager.begin(selected(["documents"]));
  assert(Date.parse(String(short.result.expires_at)) <= Date.now() + 10_000);
  assert.equal(await manager.cancelPending(String(short.result.request_id), short.claim), true);
  assert.deepEqual(manager.listAccounts(), []);
});

test("expired browser requests can be cancelled and replaced without borrowing an account", async () => {
  await setup();
  const old = await manager.begin(selected(["documents"])), oldId = String(old.result.request_id);
  const path = join(manager.root, "requests", oldId, "request.json"), value = JSON.parse(readFileSync(path, "utf8"));
  value.expires_at = "2000-01-01T00:00:00Z"; writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  assert.equal(await manager.cancelPending(oldId, old.claim), true);
  const fresh = await manager.begin(selected(["meetings"]));
  assert.notEqual(fresh.result.request_id, oldId);
  assert.deepEqual(manager.listAccounts(), []);
});

test("verified refresh is rechecked once in the same native context before collecting four streams", async () => {
  await setup(true);
  const execution = manager.legacyExecution()!;
  statusPlan([refreshedStatus, {}]);
  const config = larkAccountConfig(manager.config, execution), store = new Store(config, { readOnly: false }); store.initialize();
  const result = await collectLark(config, store, { account: execution });
  assert.equal(result.code, 0);
  assert.equal(result.result.streams_completed, 4);
  const calls = nativeCalls(), statuses = calls.filter(call => call.args[0] === "auth");
  assert.equal(statuses.length, 5, "only the first stream needs one extra status check");
  assert(statuses.every(call => call.root === source && JSON.stringify(call.args) === JSON.stringify(["auth", "status", "--json", "--verify", "--profile", "cli_fixture"])));
  assert.equal(calls.filter(call => call.args[0] === "drive").length, 1, "identity recheck does not replay document discovery");
});

test("authorization uses the refreshed scope receipt and normal ready needs only one call", async () => {
  await setup(); await login("ou_a", "Member A", selected(["documents"]));
  const account = manager.listAccounts()[0]!;
  statusPlan([refreshedStatus, { user: { scope: sharingScopes(account.sharing).join(" ") } }]);
  const result = manager.authorization(account.id);
  assert.equal(result.verified, true);
  assert.equal(result.status, "valid");
  assert.deepEqual(result.missing_scopes, []);
  assert.equal(result.needs_additional_authorization, false);
  assert.equal(nativeCalls().length, 2);
  statusPlan([{}]);
  manager.verifyExecution(manager.executions()[0]!);
  assert.equal(nativeCalls().length, 1);
});

test("legacy verified ready responses remain single-call without weakening refresh prerequisites", async () => {
  await setup(true);
  const execution = manager.legacyExecution()!, omit = ["identity", "user.available", "user.verified"];
  statusPlan([{ omit }]);
  manager.verifyExecution(execution);
  assert.equal(nativeCalls().length, 1);
  statusPlan([{ ...refreshedStatus, omit }, {}]);
  assert.throws(() => manager.verifyExecution(execution), LarkNativeError);
  assert.equal(nativeCalls().length, 1, "incomplete refresh proof cannot trigger the second read");
});

test("refresh verification has one total 45-second deadline", async (context) => {
  await setup(true);
  const execution = manager.legacyExecution()!;
  statusPlan([refreshedStatus, {}]);
  const times = [0, 0, 45_001];
  const clock = context.mock.method(Date, "now", () => times.shift() ?? 45_001);
  try {
    assert.throws(() => manager.verifyExecution(execution), (error: unknown) => error instanceof LarkNativeError && error.category === "transient" && error.diagnostic?.reason === "identity-check-timeout" && error.diagnostic.attempt === 2);
    assert.equal(nativeCalls().length, 1, "no new process is started after the first check exhausts the shared deadline");
  } finally { clock.mock.restore(); }
});

test("refresh recheck cannot authorize unverified, unavailable, bot or mismatched identities", async () => {
  await setup(true);
  const execution = manager.legacyExecution()!;
  for (const step of [
    { ...refreshedStatus, top: { verified: false } },
    { user: { ...refreshedStatus.user, verified: false } },
    { user: { ...refreshedStatus.user, available: false } },
    { ...refreshedStatus, top: { identity: "bot" } },
    { ...refreshedStatus, top: { appId: "cli_other" } },
    { user: { ...refreshedStatus.user, openId: "ou_other" } },
    { user: { status: "missing" } },
    { user: { status: "expired" } },
    { user: { status: "verify_failed" } },
    { user: { status: "future_unknown_status" } },
    { user: { status: "ready", available: false } },
    { user: { status: "ready", available: null } },
    { user: { status: "ready", available: "true" } },
    { user: { status: "ready", verified: false } },
    { user: { status: "ready", verified: null } },
    { user: { status: "ready", verified: "true" } },
  ]) {
    statusPlan([step, {}]);
    assert.throws(() => manager.verifyExecution(execution), LarkNativeError);
    assert.equal(nativeCalls().length, 1, JSON.stringify(step));
  }
});

test("second identity check remains bound to the first identity and never loops", async () => {
  await setup(true);
  const execution = manager.legacyExecution()!;
  for (const step of [{ top: { appId: "cli_other" } }, { user: { openId: "ou_other" } }]) {
    statusPlan([refreshedStatus, step]);
    assert.throws(() => manager.verifyExecution(execution), (error: unknown) => error instanceof LarkNativeError && error.diagnostic?.reason === "identity-mismatch");
    assert.equal(nativeCalls().length, 2);
  }
  for (const step of [
    { top: { verified: false } },
    ...[false, null, "true"].flatMap(value => [{ user: { verified: value } }, { user: { available: value } }]),
  ]) {
    statusPlan([refreshedStatus, step]);
    assert.throws(() => manager.verifyExecution(execution), (error: unknown) => error instanceof LarkNativeError && error.diagnostic?.reason === "user-not-verified");
    assert.equal(nativeCalls().length, 2, "a ready second status cannot override invalid verification flags");
  }
  statusPlan([refreshedStatus, refreshedStatus, {}]);
  assert.throws(() => manager.verifyExecution(execution), (error: unknown) => error instanceof LarkNativeError && error.category === "transient" && error.diagnostic?.reason === "refresh-state-not-settled");
  assert.equal(nativeCalls().length, 2);
  statusPlan([refreshedStatus, { user: { openId: "ou_other" } }]);
  await assert.rejects(manager.setup({ executable, config_dir: source, data_dir: data }, { legacyAccount: true }), /does not match/);
  assert.equal(manager.legacyExecution()!.open_id, "ou_owner", "initial discovery cannot enroll a different second-read user");
});

test("identity failures retain safe native diagnostics and the same retry window", async () => {
  await setup(true);
  const execution = manager.legacyExecution()!, config = larkAccountConfig(manager.config, execution), store = new Store(config, { readOnly: false }); store.initialize();
  const secret = "PRIVATE_CLI_BODY_MUST_NOT_BE_PERSISTED";
  statusPlan([refreshedStatus, { exit: 1, error: { type: "validation", subtype: "invalid_parameter", code: 99992402, message: `auth required ${secret}`, access_token: secret, data: secret } }]);
  const failed = await collectLark(config, store, { streams: ["docs.opened"], account: execution });
  assert.deepEqual(failed.result.error_categories, ["parse"], "native validation is not an authorization failure");
  const failure = (failed.result.failures as Array<Record<string, any>>)[0]!;
  assert.equal(failure.stage, "identity");
  assert.equal(failure.diagnostic.attempt, 2);
  assert.equal(failure.diagnostic.native_code, 99992402);
  assert.equal(failure.diagnostic.native_subtype, "invalid_parameter");
  assert(!JSON.stringify(failed).includes(secret));
  assert(!String(store.getState("lark.failure.docs.opened")).includes(secret));
  assert.equal(nativeCalls().filter(call => call.args[0] === "drive").length, 0);
  const plan = (collectorPlan(config, store, ["docs.opened"]).plans as Array<{ resumed: boolean; window: { start: string; end: string } }>)[0]!;
  assert.equal(plan.resumed, true);
  statusPlan([{}]);
  const recovered = await collectLark(config, store, { streams: ["docs.opened"], account: execution });
  assert.equal(recovered.code, 0);
  const search = nativeCalls().find(call => call.args[0] === "drive")!.args;
  assert.equal(search[search.indexOf("--opened-since") + 1], plan.window.start);
  assert.equal(search[search.indexOf("--opened-until") + 1], plan.window.end);
  assert.equal(store.getState("lark.failure.docs.opened"), "null");
});

test("invalid native output and process failure are not collapsed into auth", async () => {
  await setup(true);
  const execution = manager.legacyExecution()!;
  statusPlan([{ raw: "not JSON PRIVATE_NATIVE_BODY" }]);
  assert.throws(() => manager.verifyExecution(execution), (error: unknown) => error instanceof LarkNativeError && error.category === "parse" && !error.message.includes("PRIVATE_NATIVE_BODY"));
  statusPlan([{ top: { verified: false }, user: { verified: false, available: false, error: { type: "authorization", subtype: "missing_scope", code: 99991679, missing_scopes: ["docs:document.content:read"], message: "PRIVATE_NATIVE_BODY" } } }]);
  assert.throws(() => manager.verifyExecution(execution), (error: unknown) => error instanceof LarkNativeError && error.category === "permission" && error.diagnostic?.missing_scopes?.[0] === "docs:document.content:read" && !JSON.stringify(error.diagnostic).includes("PRIVATE_NATIVE_BODY"));
  statusPlan([]);
  chmodSync(executable, 0o600);
  try {
    assert.throws(() => manager.verifyExecution(execution), (error: unknown) => error instanceof LarkNativeError && error.category === "process" && error.diagnostic?.process_code === "EACCES");
  } finally { chmodSync(executable, 0o700); }
});

test("a sharing revocation during the identity check still blocks document access", async () => {
  await setup(); await login("ou_a", "Member A", selected(["documents"]));
  const execution = manager.executions()[0]!, config = larkAccountConfig(manager.config, execution), store = new Store(config, { readOnly: false }); store.initialize();
  statusPlan([refreshedStatus, { revoke_path: manager.statePath }]);
  const result = await collectLark(config, store, { streams: ["docs.opened"], account: execution });
  assert.equal(result.code, 2);
  assert.equal(nativeCalls().filter(call => call.args[0] === "drive").length, 0);
  assert.equal(manager.listAccounts()[0]!.paused, true);
});

test("four categories require explicit choices and OAuth scopes never use all or recommend", () => {
  assert.throws(() => sharingSelection({ documents: true }), /all four/);
  assert.throws(() => sharingSelection({ ...selected([]), mail: true }), /unknown/);
  const scopes = sharingScopes(selected(["documents"]));
  assert(scopes.includes("docx:document:readonly"));
  assert(!scopes.some(scope => /mail|approval|send_as_user|document:delete/.test(scope)));
  assert(!scopes.includes("im:message.p2p_msg:get_as_user"));
});

test("native app configuration is seeded without copying or changing another user's login", async () => {
  await setup();
  const original = readFileSync(join(source, "config.json"), "utf8");
  const request = await manager.begin(selected(["documents"]));
  assert.equal(request.result.qr_available, true);
  assert.equal(manager.qr(String(request.result.request_id), request.claim).length, 8);
  assert.throws(() => manager.qr(String(request.result.request_id), "another-browser"), /another browser/);
  assert.equal(manager.pending(String(request.result.request_id), request.claim).qr_available, true);
  const pending = JSON.parse(readFileSync(join(manager.root, "requests", String(request.result.request_id), "config", "config.json"), "utf8"));
  assert.deepEqual(pending.apps[0].users, []);
  assert.equal(readFileSync(join(source, "config.json"), "utf8"), original);
  const calls = readFileSync(join(data, "calls.jsonl"), "utf8");
  assert(calls.includes('"--scope"'));
  assert(!calls.includes('"--recommend"'));
  assert(!calls.includes('"use"'));
  assert(!JSON.stringify(request.result).includes("device_code"));
  assert(!JSON.stringify(request.result).includes("appSecret"));
});

test("two members retain distinct native contexts and can only update their own session account", async () => {
  await setup();
  const a = await login("ou_a", "Member A", selected(["documents"]));
  const b = await login("ou_b", "Member B", selected(["group-chat", "meetings"]));
  assert.notEqual(a.account.account_id, b.account.account_id);
  const contexts = manager.executions(); assert.equal(contexts.length, 2);
  assert.notEqual(contexts[0]!.environment.LARKSUITE_CLI_CONFIG_DIR, contexts[1]!.environment.LARKSUITE_CLI_CONFIG_DIR);
  for (const context of contexts) manager.verifyExecution(context);
  const previousB = manager.sessionAccount(b.token).sharing;
  await manager.updateSession(a.token, "sharing", { "private-chat": true, documents: false });
  assert.deepEqual(manager.sessionAccount(b.token).sharing, previousB);
  assert.equal(manager.sessionAccount(a.token).sharing["private-chat"], true);
  assert.equal(manager.publicAccount(manager.sessionAccount(a.token)).knowledge_visibility, "shared");
  assert.throws(() => manager.sessionAccount("untrusted-other-browser"));
});

test("login claims are browser-bound and single use after management session creation", async () => {
  await setup();
  const request = await manager.begin(selected(["meetings"]));
  assert.throws(() => manager.poll(String(request.result.request_id), "another-browser"), /another browser/);
  const deadline = Date.now() + 6000;
  let result = manager.poll(String(request.result.request_id), request.claim);
  while (result.status === "awaiting_user" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 30)); result = manager.poll(String(request.result.request_id), request.claim); }
  assert.equal(result.status, "ready");
  manager.claimSession(String(request.result.request_id), request.claim);
  assert.throws(() => manager.claimSession(String(request.result.request_id), request.claim), /another browser/);
});

test("a mismatched native application never enrolls or enables collection", async () => {
  await setup(); writeFileSync(join(data, "control.json"), JSON.stringify({ user: "ou_a", name: "Member A", wrong_app: true }));
  const request = await manager.begin(selected(["documents"]));
  let result = manager.poll(String(request.result.request_id), request.claim);
  const deadline = Date.now() + 6000;
  while (result.status === "awaiting_user" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 30)); result = manager.poll(String(request.result.request_id), request.claim); }
  assert.equal(result.status, "failed"); assert.deepEqual(manager.executions(), []);
  assert(!JSON.stringify(result).includes("fixture-code"));
});

test("pause, changed sharing and disconnect invalidate captured collection authority", async () => {
  await setup(); const a = await login("ou_a", "Member A", selected(["documents"]));
  const execution = manager.executions()[0]; assert.ok(execution); manager.assertExecution(execution, "docs.opened");
  const revision = manager.policyRevision();
  assert.throws(() => manager.assertExecution(execution, "im.p2p"), /consent changed/);
  await manager.updateSession(a.token, "pause");
  assert(manager.policyRevision() > revision, "changes in the same wall-clock second still wake collection");
  assert.deepEqual(manager.executions(), []); assert.throws(() => manager.assertExecution(execution, "docs.opened"), /consent changed/);
  await manager.updateSession(a.token, "resume"); assert.equal(manager.executions().length, 1);
  await manager.updateSession(a.token, "disconnect"); assert.deepEqual(manager.executions(), []);
  await assert.rejects(manager.updateSession(a.token, "resume"), /reconnect/);
  const changes = manager.listAccounts()[0]!.changes!;
  assert.deepEqual(changes.map(change => change.action), ["connect", "pause", "resume", "disconnect"]);
  assert.equal(changes[0]!.sharing.documents, true);
  assert.doesNotMatch(JSON.stringify(changes), /ou_a|fixture-code|Member A/);
});

test("legacy installation is untouched until its owner explicitly manages sharing", async () => {
  assert.equal(existsSync(manager.root), false);
  assert.equal(manager.usesLegacyCollector(), true);
  assert.equal(hasLarkCollectors(manager.config), true);
  await setup(true);
  assert.deepEqual(manager.listAccounts(), []); assert.equal(manager.usesLegacyCollector(), true);
  const legacy = await login("ou_owner", "Owner", selected([]), "manage");
  assert.deepEqual(manager.sessionAccount(legacy.token).sharing, selected([...LARK_SHARE_KINDS]));
  assert.equal(manager.sessionAccount(legacy.token).consent_version, 0);
  assert.equal(manager.usesLegacyCollector(), false);
  assert.equal(manager.executions()[0]!.provider_namespace, "");
});

test("member and legacy checkpoints do not overwrite one another", async () => {
  await setup(); await login("ou_a", "Member A", selected(["documents"])); await login("ou_b", "Member B", selected(["documents"]));
  const store = new Store(manager.config, { readOnly: false }); store.initialize();
  const contexts = manager.executions();
  const aConfig = larkAccountConfig(manager.config, contexts[0]!), bConfig = larkAccountConfig(manager.config, contexts[1]!);
  const database = store.connect();
  try {
    for (const [provider, date] of [["lark", "2026-01-01T00:00:00Z"], [`lark:${contexts[0]!.account_id}`, "2026-02-01T00:00:00Z"], [`lark:${contexts[1]!.account_id}`, "2026-03-01T00:00:00Z"]] as const) database.prepare("INSERT INTO collector_checkpoints(provider,stream,discovered_through,status,updated_at) VALUES(?,'docs.opened',?,'idle',?)").run(provider, date, date);
  } finally { database.close(); }
  const plans = [manager.config, aConfig, bConfig].map(config => collectorPlan(config, new Store(config), ["docs.opened"]).plans as Array<{window:{start:string}}>);
  assert.notEqual(plans[0]![0]!.window.start, plans[1]![0]!.window.start);
  assert.notEqual(plans[1]![0]!.window.start, plans[2]![0]!.window.start);
});

test("verified legacy native provider works without shell env and refuses identity drift without blocking members", async () => {
  await setup(true);
  const execution = manager.legacyExecution()!;
  assert.equal(execution.provider_namespace, "");
  assert.equal(execution.consent_version, 0);
  assert.deepEqual(manager.listAccounts(), []);
  const store = new Store(manager.config, { readOnly: false }); store.initialize();
  const first = await collectLarkAll(manager.config, store, { streams: ["docs.opened"] });
  assert.equal(first.code, 0);
  const calls = readFileSync(join(data, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert(calls.some(call => call.args[0] === "drive" && call.root === source));
  const sourceConfig = JSON.parse(readFileSync(join(source, "config.json"), "utf8"));
  sourceConfig.apps[0].users = [{ userOpenId: "ou_other", userName: "Other" }];
  writeFileSync(join(source, "config.json"), JSON.stringify(sourceConfig), { mode: 0o600 });
  assert.throws(() => manager.verifyExecution(execution), /does not match/);
  await login("ou_a", "Member A", selected(["documents"]));
  const database = store.connect();
  try { database.prepare("UPDATE collector_checkpoints SET discovered_through='2026-01-01T00:00:00Z' WHERE provider='lark'").run(); }
  finally { database.close(); }
  const second = await collectLarkAll(manager.config, store, { streams: ["docs.opened"] });
  assert.equal(second.code, 2);
  const results = second.result.accounts as Array<Record<string, unknown>>;
  assert.equal(results[0]!.status, "degraded");
  assert.equal(results[1]!.status, "ok");
  assert.equal(manager.listAccounts().length, 1, "legacy setup does not silently enroll a member");
});

test("only selected streams run and the global collector disable still applies to every member", async () => {
  await setup(); await login("ou_a", "Member A", selected(["documents"]));
  const execution = manager.executions()[0]; assert.ok(execution);
  const config = larkAccountConfig(manager.config, execution), store = new Store(config, { readOnly: false }); store.initialize();
  const value = await collectLark(config, store, { streams: ["docs.opened"], account: execution });
  assert.equal(value.code, 0);
  const calls = readFileSync(join(data, "calls.jsonl"), "utf8");
  assert(calls.includes('"drive","+search"'));
  assert(!calls.includes('"im","+messages-search"'));
  manager.config.connectors = { lark: { enabled: false } };
  assert.equal(hasLarkCollectors(manager.config), false);
  const result = await collectLarkAll(manager.config, new Store(manager.config));
  assert.equal(result.result.status, "disabled");
});

test("private state with unsafe permissions is refused", async () => {
  await setup(); chmodSync(manager.statePath, 0o644);
  assert.throws(() => manager.listAccounts(), /untrusted/);
});

test("missing legacy native configuration stays an isolated collector failure while enrolled members continue", async () => {
  await setup(true); await login("ou_a", "Member A", selected(["documents"]));
  rmSync(join(source, "config.json"));
  const store = new Store(manager.config, { readOnly: false }); store.initialize();
  const result = await collectLarkAll(manager.config, store, { streams: ["docs.opened"] });
  const accounts = result.result.accounts as Array<Record<string, unknown>>;
  assert.equal(result.code, 2);
  assert.equal(accounts[0]!.account, "legacy"); assert.equal(accounts[0]!.status, "degraded");
  assert.equal(accounts[1]!.account_id, manager.listAccounts()[0]!.id); assert.equal(accounts[1]!.status, "ok");
});

test("bounded member collection completes one fair sweep instead of starving later accounts", async () => {
  manager.config.connectors = { lark: { enabled: false } };
  await setup();
  for (const user of ["ou_a", "ou_b", "ou_c"]) await login(user, user, selected(["documents"]));
  manager.config.connectors = { lark: { enabled: true } };
  const store = new Store(manager.config, { readOnly: false }); store.initialize();
  const first = await collectLarkAll(manager.config, store);
  assert.equal((first.result.accounts as unknown[]).length, 2);
  assert.equal(first.result.accounts_remaining, 1);
  const second = await collectLarkAll(manager.config, store);
  assert.equal((second.result.accounts as unknown[]).length, 1);
  assert.equal(second.result.accounts_remaining, 0);
  assert.equal(store.getState("lark.members.pending"), "0");
  const database = store.connect();
  try { assert.equal((database.prepare("SELECT COUNT(DISTINCT provider) n FROM collector_checkpoints WHERE provider LIKE 'lark:%'").get() as {n:number}).n, 3); }
  finally { database.close(); }
});

test("HTTP self-service binds OAuth to its browser and rejects cross-member and cross-origin updates", async () => {
  await setup();
  const configPath = join(manager.config._brain_home, "config.json");
  const persisted = JSON.parse(readFileSync(configPath, "utf8"));
  persisted.connectors = { ...persisted.connectors, lark: { enabled: true } };
  writeFileSync(configPath, JSON.stringify(persisted));
  const oldRegistry = process.env.BUSINESS_WIKI_OSS_REGISTRY;
  process.env.BUSINESS_WIKI_OSS_REGISTRY = join(directory, "registry", "instances.json");
  await registerInstance(manager.config);
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "--brain-home", manager.config._brain_home, "ui", "--host", "127.0.0.1", "--port", "0"], { env: { ...process.env, BUSINESS_WIKI_OSS_NO_UPDATE_CHECK: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.resume();
  try {
    const deadline = Date.now() + 8000;
    let ready: {url?:string} = {};
    while (!ready.url && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
      for (const line of output.split("\n")) { try { const parsed = JSON.parse(line); if (parsed.status === "ready") ready = parsed; } catch { /* Wait for the native ready receipt. */ } }
    }
    assert.ok(ready.url, output);
    const base = new URL(ready.url), id = new URLSearchParams(base.search).get("workspace")!;
    const endpoint = (name: string): string => `${base.origin}/api/lark/${name}?workspace=${id}`;
    const metaResponse = await fetch(endpoint("meta")), meta = await metaResponse.json() as {csrf_token:string};
    assert.equal(metaResponse.status, 200);
    const headers = { "content-type": "application/json", "x-business-wiki-oss-csrf": meta.csrf_token, origin: base.origin };
    const originalState = readFileSync(manager.statePath, "utf8");
    const invite = await requestLarkOnboarding({ base: `${base.origin}/?t=OWNER_TOKEN`, instance: id, action: "offer", selection: selected(["documents"]) });
    assert.equal(invite.should_notify, true);
    assert.equal(invite.enrollment_verified, false);
    assert(!String(invite.management_url).includes("OWNER_TOKEN"));
    const receipt = String(invite.receipt);
    assert.equal(new URL(String(invite.management_url)).searchParams.get("share"), "documents");
    const repeated = await requestLarkOnboarding({ base: base.origin, instance: id, action: "offer", receipt });
    assert.equal(repeated.should_notify, false); assert.equal(repeated.status, "invited");
    const skippedInvite = await requestLarkOnboarding({ base: base.origin, instance: id, action: "offer" });
    const skipped = await requestLarkOnboarding({ base: base.origin, instance: id, action: "skip", receipt: String(skippedInvite.receipt) });
    assert.equal(skipped.status, "skipped"); assert.equal(skipped.should_notify, false);
    assert.equal(readFileSync(manager.statePath, "utf8"), originalState, "offers/skip never enroll the host or mutate consent");
    const noHeader = await fetch(endpoint("onboarding/offer"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(noHeader.status, 403);
    const foreignInvite = await fetch(endpoint("onboarding/offer"), { method: "POST", headers: { "content-type": "application/json", "x-business-wiki-oss-onboarding": "1", origin: "https://example.invalid" }, body: "{}" });
    assert.equal(foreignInvite.status, 403);
    const beginResponse = await fetch(endpoint("begin"), { method: "POST", headers, body: JSON.stringify({ sharing: selected(["documents"]), purpose: "connect", confirm_shared: true, onboarding_receipt: receipt }) });
    assert.equal(beginResponse.status, 200);
    const login = await beginResponse.json() as {request_id:string};
    const flowCookie = beginResponse.headers.get("set-cookie")!.split(";")[0]!;
    const recovered = await fetch(endpoint("pending"), { headers: { cookie: flowCookie } });
    const recoveredFlow = await recovered.json() as {request_id:string}; assert.equal(recoveredFlow.request_id, login.request_id);
    const anonymousPending = await fetch(endpoint("pending")); assert.equal((await anonymousPending.json() as {request_id:unknown}).request_id, null);
    const forged = await fetch(endpoint("poll"), { method: "POST", headers, body: JSON.stringify({ request_id: login.request_id }) });
    assert.equal(forged.status, 401);
    let sessionCookie = "", progress: {status?:string} = {};
    while (!sessionCookie && Date.now() < deadline) {
      const response = await fetch(endpoint("poll"), { method: "POST", headers: { ...headers, cookie: flowCookie }, body: JSON.stringify({ request_id: login.request_id }) });
      progress = await response.json(); assert.equal(response.status, 200);
      if (progress.status === "ready") sessionCookie = response.headers.get("set-cookie")!.split(";")[0]!;
      else await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(sessionCookie, JSON.stringify(progress));
    const callsBeforeStatus = nativeCalls().length;
    const connected = await requestLarkOnboarding({ base: base.origin, instance: id, action: "status", receipt });
    assert.equal(connected.status, "connected"); assert.equal(connected.enrollment_verified, true);
    assert.equal(connected.chat_identity_verified, false); assert.deepEqual(connected.sharing, selected(["documents"]));
    assert.equal(nativeCalls().length, callsBeforeStatus, "receipt lookup never refreshes credentials");
    for (const privateValue of ["ou_a", "Member A", "account_id", "device_code", "fixture-code", "appSecret", "config_dir"]) assert(!JSON.stringify(connected).includes(privateValue));
    const me = await fetch(endpoint("me"), { headers: {cookie: sessionCookie} });
    const profile = await me.json() as {account:{name:string}};assert.equal(profile.account.name, "Member A");
    assert(!JSON.stringify(profile).includes("config_dir"));assert(!JSON.stringify(profile).includes("appSecret"));
    const alreadySignedIn = await requestLarkOnboarding({ base: base.origin, instance: id, action: "offer" });
    await fetch(String(alreadySignedIn.management_url), { headers: {cookie: sessionCookie} });
    await fetch(endpoint("me"), { headers: {cookie: sessionCookie} });
    const beforeConfirm = await requestLarkOnboarding({ base: base.origin, instance: id, action: "status", receipt: String(alreadySignedIn.receipt) });
    assert.equal(beforeConfirm.status, "invited", "opening a page with an existing cookie must not associate an invitation");
    const anonymousConfirm = await fetch(endpoint("onboarding-confirm"), { method: "POST", headers, body: JSON.stringify({ onboarding_receipt: alreadySignedIn.receipt }) });
    assert.equal(anonymousConfirm.status, 401);
    const beforeConfirmationState = readFileSync(manager.statePath, "utf8");
    const ownConfirm = await fetch(endpoint("onboarding-confirm"), { method: "POST", headers: { ...headers, cookie: sessionCookie }, body: JSON.stringify({ onboarding_receipt: alreadySignedIn.receipt }) });
    assert.equal(ownConfirm.status, 200);
    assert.equal(readFileSync(manager.statePath, "utf8"), beforeConfirmationState, "existing member can confirm without reauthorization or consent changes");
    const forgedUpdate = await fetch(endpoint("update"), { method: "POST", headers: { ...headers, cookie: `business_wiki_oss_lark_member_${id}=${receipt}` }, body: JSON.stringify({ action: "pause" }) });
    assert.equal(forgedUpdate.status, 401, "a receipt is not a management cookie");
    const crossMember = await fetch(endpoint("update"), { method: "POST", headers: { ...headers, cookie: sessionCookie }, body: JSON.stringify({ action: "pause", account_id: "b".repeat(32) }) });
    assert.equal(crossMember.status, 400);
    const crossOrigin = await fetch(endpoint("update"), { method: "POST", headers: { ...headers, cookie: sessionCookie, origin: "https://example.invalid" }, body: JSON.stringify({ action: "pause" }) });
    assert.equal(crossOrigin.status, 403);
    const noConsent = await fetch(endpoint("update"), { method: "POST", headers: { ...headers, cookie: sessionCookie }, body: JSON.stringify({ action: "sharing", sharing: { "private-chat": true } }) });
    assert.equal(noConsent.status, 400);
    const ownConsent = await fetch(endpoint("update"), { method: "POST", headers: { ...headers, cookie: sessionCookie }, body: JSON.stringify({ action: "sharing", sharing: { "private-chat": true }, confirm_shared: true }) });
    assert.equal(ownConsent.status, 200);
    const pause = await fetch(endpoint("update"), { method: "POST", headers: { ...headers, cookie: sessionCookie }, body: JSON.stringify({ action: "pause" }) });
    assert.equal(pause.status, 200);assert.equal(manager.listAccounts()[0]!.paused, true);
    const paused = await requestLarkOnboarding({ base: base.origin, instance: id, action: "offer", receipt });
    assert.equal(paused.status, "paused"); assert.equal(paused.should_notify, false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "close"); }
    if (oldRegistry === undefined) delete process.env.BUSINESS_WIKI_OSS_REGISTRY; else process.env.BUSINESS_WIKI_OSS_REGISTRY = oldRegistry;
  }
});

test("initial account HTTP management requires owner access and reuses the native grant without OAuth", async () => {
  await setup(true);
  const colleague = await login("ou_a", "Member A", selected(["documents"]));
  const colleagueBefore = manager.sessionAccount(colleague.token);
  const nativeBefore = readFileSync(join(source, "config.json"), "utf8");
  const configPath = join(manager.config._brain_home, "config.json");
  const persisted = JSON.parse(readFileSync(configPath, "utf8"));
  persisted.connectors = { ...persisted.connectors, lark: { enabled: true } };
  writeFileSync(configPath, JSON.stringify(persisted));
  const oldRegistry = process.env.BUSINESS_WIKI_OSS_REGISTRY;
  process.env.BUSINESS_WIKI_OSS_REGISTRY = join(directory, "registry", "instances.json");
  await registerInstance(manager.config);
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "--brain-home", manager.config._brain_home, "ui", "--host", "0.0.0.0", "--port", "0"], { env: { ...process.env, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", chunk => { output += String(chunk); }); child.stderr.resume();
  try {
    const deadline = Date.now() + 8000;
    let ready: {url?: string} = {};
    while (!ready.url && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
      for (const line of output.split("\n")) { try { const value = JSON.parse(line); if (value.status === "ready") ready = value; } catch { /* Wait for ready. */ } }
    }
    assert(ready.url);
    const url = new URL(ready.url), base = `http://127.0.0.1:${url.port}`, id = url.searchParams.get("workspace")!;
    const endpoint = (name: string): string => `${base}/api/manage/lark-initial/${name}?workspace=${id}`;
    const unauthorized = await fetch(endpoint("me")); assert.equal(unauthorized.status, 401);
    const bootstrap = await fetch(`${base}/api/instances${url.search}`);
    assert.equal(bootstrap.status, 200);
    const ownerCookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
    const metaResponse = await fetch(endpoint("meta"), { headers: { cookie: ownerCookie } });
    const meta = await metaResponse.json() as { csrf_token: string };
    const headers = { cookie: ownerCookie, "content-type": "application/json", "x-business-wiki-oss-csrf": meta.csrf_token, origin: base };
    const selfService = await (await fetch(`${base}/api/lark/meta?workspace=${id}`)).json() as { csrf_token: string };
    assert.ok(selfService.csrf_token);
    assert.notEqual(selfService.csrf_token, meta.csrf_token);
    const stateBeforePreview = readFileSync(manager.statePath, "utf8");
    statusPlan([]);
    const preview = await (await fetch(endpoint("me"), { headers })).json() as Record<string, any>;
    assert.equal(preview.account.name, "Owner"); assert.equal(preview.management_authority, "host-initial-account");
    assert.equal(preview.registered, false); assert.equal(preview.account.legacy, true);
    assert.equal(readFileSync(manager.statePath, "utf8"), stateBeforePreview, "owner GET only previews");
    const publicMe = await (await fetch(`${base}/api/lark/me?workspace=${id}`, { headers })).json() as Record<string, unknown>;
    assert.equal(publicMe.signed_in, false, "owner administration does not become a personal browser identity");
    const post = (body: unknown, override: Record<string, string> = {}) => fetch(endpoint("update"), { method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(body) });
    assert.equal((await post({ action: "pause" }, { cookie: "" })).status, 401);
    assert.equal((await post({ action: "pause" }, { origin: "https://foreign.invalid" })).status, 403);
    assert.equal((await post({ action: "pause" }, { "x-business-wiki-oss-csrf": "wrong" })).status, 403);
    assert.equal((await post({ action: "pause" }, { "x-business-wiki-oss-csrf": selfService.csrf_token })).status, 403);
    assert.equal((await post({ action: "pause", account_id: colleague.account.account_id })).status, 400);
    const changed = await post({ action: "sharing", sharing: { documents: false } });
    assert.equal(changed.status, 200);
    const changedBody = await changed.json() as Record<string, any>;
    assert.equal(changedBody.account.sharing.documents, false); assert.equal(changedBody.oauth_started, false);
    assert.equal((await post({ action: "sharing", sharing: { documents: true } })).status, 400);
    assert.equal((await post({ action: "sharing", sharing: { documents: true }, confirm_shared: true })).status, 200);
    assert.equal((await post({ action: "disconnect" })).status, 200);
    assert.equal(manager.usesLegacyCollector(), false, "disconnect never revives the old collector");
    assert.equal((await post({ action: "resume" })).status, 200, "existing valid initial grant can reconnect without OAuth");
    const final = await (await fetch(endpoint("me"), { headers })).json() as Record<string, any>;
    assert.equal(final.registered, true); assert.equal(final.account.connected, true);
    assert.equal(readFileSync(join(source, "config.json"), "utf8"), nativeBefore);
    assert.deepEqual(manager.sessionAccount(colleague.token), colleagueBefore);
    assert.equal(nativeCalls().filter(call => call.args[0] === "auth" && call.args[1] === "login").length, 0);
    assert(!JSON.stringify(final).includes("config_dir")); assert(!JSON.stringify(final).includes("appSecret"));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "close"); }
    if (oldRegistry === undefined) delete process.env.BUSINESS_WIKI_OSS_REGISTRY; else process.env.BUSINESS_WIKI_OSS_REGISTRY = oldRegistry;
  }
});

test("pause during a successful native fetch does not advance the active window or write returned data", async () => {
  await setup(); await login("ou_a", "Member A", selected(["documents"]));
  const account = manager.executions()[0]!;
  const config = larkAccountConfig(manager.config, account);
  const store = new Store(config, {readOnly:false}); store.initialize();
  writeFileSync(join(data, "control.json"), JSON.stringify({pause_fetch:manager.statePath}));
  const receipt = await collectLark(config, store, {streams:["docs.opened"],account});
  assert.deepEqual(receipt.result.error_categories,["policy-changed"]);
  assert.equal(receipt.result.alert_required,false);
  const db = store.connect();
  try {
    const row = db.prepare("SELECT * FROM collector_checkpoints").get()!;
    assert.ok(row.active_window_start); assert.equal(row.discovered_through,null);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM collector_items").get()?.n,0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM collector_runs").get()?.n,0);
  } finally { db.close(); }
});

test("a master pause works during a collection and an immediate resume cannot revive its stale authority",async()=>{
  await setup(); await login("ou_a","Member A",selected(["documents"]));
  const account=manager.executions()[0]!,config=larkAccountConfig(manager.config,account);
  const store=new Store(config,{readOnly:false});store.initialize();
  const lease=new ExclusiveLease(join(config._brain_home,"state","collect-lark.lock"),"busy collector");
  await lease.run(async()=>{
    await setLarkEnabled(manager.config,false);
    await setLarkEnabled(manager.config,true);
  });
  const result=await collectLark(config,store,{streams:["docs.opened"],account});
  assert.deepEqual(result.result.error_categories,["policy-changed"]);
  assert.equal(nativeCalls().filter(call=>call.args[0]==="drive").length,0);
  const updated=larkAccountConfig(manager.config,account);
  assert.equal((await collectLark(updated,new Store(updated,{readOnly:false}),{streams:["docs.opened"],account})).code,0);
  const configFile=JSON.parse(readFileSync(join(config._brain_home,"config.json"),"utf8"));
  assert.deepEqual(configFile.lark_policy_changes.map((entry:{action:string})=>entry.action),["disabled","enabled"]);
});

test("international members share a library while OAuth requests, missing scopes and expired grants remain independent", async () => {
  const configPath = join(source, "config.json"), app = JSON.parse(readFileSync(configPath, "utf8"));
  app.apps[0].brand = "lark";
  writeFileSync(configPath, JSON.stringify(app), { mode: 0o600 });
  await setup();
  const first = await login("ou_alpha", "Member Alpha", selected(["documents"]));
  const second = await login("ou_beta", "Member Beta", selected(["meetings", "group-chat"]));
  const a = manager.sessionAccount(first.token), b = manager.sessionAccount(second.token);
  assert.equal(a.brand, "lark"); assert.equal(b.brand, "lark");
  assert.notEqual(a.config_dir, b.config_dir);
  assert.equal(a.open_id, "ou_alpha"); assert.equal(b.open_id, "ou_beta");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).apps[0].users[0].userOpenId, "ou_owner");
  const missing = manager.authorization(a.id);
  assert.deepEqual(Object.keys(missing.missing_scopes_by_category as object), ["documents"]);
  assert(!JSON.stringify(missing).includes("im:message"));
  assert((missing.missing_base_scopes as string[]).includes("offline_access"));
  statusPlan([{ top: { brand: "feishu" } }, { user: { scope: sharingScopes(b.sharing) } }]);
  assert.equal((manager.authorization(a.id).diagnostic as Record<string, unknown>).reason, "brand-mismatch");
  assert.equal(manager.authorization(b.id).needs_additional_authorization, false);
  await manager.updateSession(first.token, "disconnect");
  assert.deepEqual(manager.executions().map(item => item.account_id), [b.id]);
  assert.equal(manager.publicAccount(manager.sessionAccount(second.token)).knowledge_visibility, "shared");
});

test("management and cross-brand responses cannot add scopes or leave seeded application data behind", async () => {
  await setup();
  await assert.rejects(manager.begin(selected(["documents"]), "manage"), /additional sharing categories/);
  assert.equal(existsSync(join(data, "calls.jsonl")), false);
  for (const url of ["https://accounts.larksuite.com/fixture", "https://accounts.feishu.cn.example.test/fixture", "https://user@accounts.feishu.cn/fixture"]) {
    writeFileSync(join(data, "control.json"), JSON.stringify({ verification_url: url }));
    await assert.rejects(manager.begin(selected(["documents"])), /URL does not match/);
    const config = nativeCalls().at(-1)!.root;
    assert.equal(existsSync(join(config, "config.json")), false);
    assert.equal(existsSync(join(config, "..", "authorization.png")), false);
  }
  assert.deepEqual(manager.listAccounts(), []);
  assert.equal(existsSync(join(source, "config.json")), true);
});
