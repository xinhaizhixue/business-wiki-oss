import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { initializeWorkspace, refreshInstance } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { agentStatus, setAgentModel, setAgentProvider } from "../src/installer.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const names = ["traex","codex","claude"] as const;
const run = (root: string, ...args: string[]) => spawnSync(process.execPath, [cli,...args], {
  cwd:root, encoding:"utf8", timeout:15_000,
  env:{HOME:root,PATH:"/usr/bin:/bin",BUSINESS_WIKI_OSS_UPDATE_NOTIFY:"0"},
});

test("selecting a background compiler persists per workspace independently of native capture, model choices and cooldowns", async t => {
  const root = mkdtempSync(join(tmpdir(),"compiler-policy-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const home = String(initializeWorkspace(root,{rootsMode:"none"}).brain_home);
  const file = join(home,"config.json");
  const settings = JSON.parse(readFileSync(file,"utf8"));
  assert.equal(settings.agent.provider,"auto");
  for (const name of names) settings[name].executable=process.execPath;
  writeFileSync(file,JSON.stringify(settings));
  const config=loadConfig(home);
  await setAgentModel(config,"claude","fixture-review");
  const active = agentStatus(config);
  assert.deepEqual(active.eligible,names);
  assert.equal(active.selected,"traex");
  const future = (seconds:number) => new Date(Date.now()+seconds*1000).toISOString();
  const circuitFile=join(home,"state","provider-circuits.json");
  writeFileSync(circuitFile,JSON.stringify({traex:{retry_at:future(900)}}));
  assert.equal(agentStatus(config).selected,"codex");
  writeFileSync(circuitFile,JSON.stringify({traex:{retry_at:future(900)},codex:{retry_at:future(800)}}));
  assert.equal(agentStatus(config).selected,"claude");
  writeFileSync(circuitFile,JSON.stringify({traex:{retry_at:future(900)},codex:{retry_at:future(800)},claude:{retry_at:future(850)}}));
  assert.equal(agentStatus(config).selected,"codex");
  assert.deepEqual(agentStatus(config).eligible,[]);
  for(const mode of [...names,"auto"] as const) {
    const receipt = await setAgentProvider(config,mode);
    assert.deepEqual(receipt.hooks,[]);
    assert.deepEqual(receipt.skills,[]);
    assert.equal(receipt.scheduler_reconfigured,false);
    refreshInstance(config);
    const result = run(root,"agent");
    assert.equal(result.status,0,result.stderr);
    const actual = JSON.parse(result.stdout);
    assert.equal(actual.configured,mode);
    assert.deepEqual(actual.allowed, mode==="auto"?names:[mode]);
    assert.equal(actual.fallback_allowed, mode==="auto");
    assert.equal(actual.selected, mode==="auto"?"codex":mode);
    assert.equal(actual.models.claude.effective_model,"fixture-review");
  }
});

test("invalid or absent init provider value fails before writing any workspace state", t => {
  const root=mkdtempSync(join(tmpdir(),"compiler-reject-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const args of [["--agent"],["--agent","unsupported"],["--agent","codex","--agent","auto"]]) {
    const result=run(root,"init",...args);
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/--agent/);
    assert.equal(existsSync(join(root,".business-wiki-oss")),false);
  }
});

test("an explicit probe checks the pinned login once before resuming other roles", t => {
  const root = mkdtempSync(join(tmpdir(), "compiler-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = String(initializeWorkspace(root, { rootsMode: "none", agentProvider: "traex" }).brain_home);
  const file = join(home, "config.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  const binary = join(root, "adapter");
  const count = join(root, "calls");
  const script = "#!" + process.execPath + "\nconst fs=require('fs');fs.readFileSync(0);fs.appendFileSync(" + JSON.stringify(count) + ",'x');";
  writeFileSync(binary, script + "console.error('login required');process.exit(1);", { mode: 0o700 });
  settings.traex.executable = binary;
  settings.traex.roles = { doctor: {}, extractor: {} };
  writeFileSync(file, JSON.stringify(settings));
  const circuit = join(home, "state", "provider-circuits.json");
  const waiting = { category: "agent-auth", consecutive_failures: 7, retry_at: new Date(Date.now() + 3600000).toISOString() };
  writeFileSync(circuit, JSON.stringify({ traex: waiting }));
  writeFileSync(file, JSON.stringify({ ...settings, worker: { ...settings.worker, provider_auth_cooldown_seconds: 3600 } }));
  assert.equal(run(root, "probe-models").status, 1);
  assert.equal(existsSync(count), false);
  writeFileSync(file, JSON.stringify(settings));
  assert.equal(run(root, "probe-models").status, 1);
  assert.equal(readFileSync(count, "utf8"), "x");
  assert.equal(JSON.parse(readFileSync(circuit, "utf8")).traex.consecutive_failures, 8);
  writeFileSync(binary, script + `fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1], '{"ok":true,"message":"ready"}');`);
  const probe = run(root, "probe-models");
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  assert.deepEqual(JSON.parse(probe.stdout).providers_used, ["traex"]);
  assert.equal(readFileSync(count, "utf8"), "xxx");
  assert.equal(JSON.parse(readFileSync(circuit, "utf8")).traex.consecutive_failures, 0);
});

test("an automatic model probe reports the actual fallback, including per-role attribution",t=>{
  const root=mkdtempSync(join(tmpdir(),"compiler-probe-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const home=String(initializeWorkspace(root,{rootsMode:"none"}).brain_home);
  const file=join(home,"config.json");
  const settings=JSON.parse(readFileSync(file,"utf8"));
  const reject=join(root,"offline"), accept=join(root,"ready");
  writeFileSync(reject,"#!"+process.execPath+"\nrequire('fs').readFileSync(0);console.error('login required');process.exit(1)",{mode:0o700});
  writeFileSync(accept,"#!"+process.execPath+"\nconst fs=require('fs');fs.readFileSync(0);fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1], JSON.stringify({ok:true,message:'probe'}));",{mode:0o700});
  settings.traex.executable=reject;
  settings.codex.executable=accept;
  settings.claude.executable=join(root,"absent");
  writeFileSync(file,JSON.stringify(settings));
  const circuit = join(home, "state", "provider-circuits.json");
  writeFileSync(circuit, JSON.stringify({ traex: { category: "agent-auth", consecutive_failures: 7 } }));
  const started = Date.now();
  const probe=run(root,"probe-models");
  assert.equal(probe.status,0,probe.stderr+probe.stdout);
  const result=JSON.parse(probe.stdout);
  const retry = Date.parse(JSON.parse(readFileSync(circuit, "utf8")).traex.retry_at);
  assert.ok(retry >= started + 900000 && retry <= Date.now() + 900000);
  assert.equal(result.configured,"auto");
  assert.equal(result.selected,"traex");
  assert.equal(result.provider,"codex");
  assert.deepEqual(result.providers_used,["codex"]);
  assert.equal(result.probes.length,Object.keys(settings.traex.roles).length);
  assert.ok(result.probes.length>0 && result.probes.every((p:{provider:string;ok:boolean})=>p.ok && p.provider==="codex"));
});
