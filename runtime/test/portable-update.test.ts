import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.js";
import { addText } from "../src/ingest.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { BusinessWikiConfig } from "../src/contracts.js";
import { installationStatus, installInstance, installPortableSkill, integrationFrontends } from "../src/installer.js";
import { beginUpdateIntent, clearUpdateIntent } from "../src/update-intent.js";
import { instanceId } from "../src/registry.js";
import { packageResources } from "../src/assets.js";
import { createUpdateSnapshot, installCandidateInstance, restoreUpdateSnapshot } from "../src/updater.js";

let root: string, skill: string, config: BusinessWikiConfig;
let previous: Record<string, string | undefined>;
const keys = ["HOME", "BUSINESS_WIKI_OSS_MACHINE_HOME", "BUSINESS_WIKI_OSS_REGISTRY", "CLAUDE_CONFIG_DIR"] as const;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wiki-portable-update-"));
  previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.CLAUDE_CONFIG_DIR = join(root, ".claude");
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(root, "machine");
  process.env.BUSINESS_WIKI_OSS_REGISTRY = join(root, "registry", "instances.json");
  const workspace = join(root, "workspace"); mkdirSync(workspace);
  config = loadConfig(String(initializeWorkspace(workspace, { rootsMode: "none" }).brain_home));
  skill = join(root, "some-other-agent", "skills", "business-wiki-oss");
  installPortableSkill(skill);
  writeFileSync(join(config._brain_home, "state", "install.json"), JSON.stringify({ frontends: [], frontends_mode: "none", skill_directory: skill, scheduler: { platform: "manual" } }));
});
afterEach(() => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  rmSync(root, { recursive: true, force: true });
});

const candidate = { commit: "fixture", version: "9.0.0-test", resources: "unused", bundle: "unused", database_compatibility: "unknown" };

test("CLI-only update snapshots preserve the portable directory and avoid native hooks", async () => {
  const hook = join(root, ".codex", "hooks.json");
  mkdirSync(join(root, ".codex")); writeFileSync(hook, "Original native hooks");
  writeFileSync(join(skill, "custom.md"), "Custom file before update");
  const source = readFileSync(join(skill, "SKILL.md"), "utf8");
  const snapshotRoot = join(root, "snapshot");
  const snapshot = await createUpdateSnapshot(snapshotRoot, [config], candidate, new Map([[config._brain_home, { platform: "manual" }]]));
  assert.equal(snapshot.instances[0]?.frontends_mode, "none");
  assert.deepEqual(snapshot.instances[0]?.frontends, []);
  assert.equal(snapshot.instances[0]?.skill_directory, skill);
  assert.equal(snapshot.entries.filter(entry => entry.target === skill).length, 1);
  assert.ok(!snapshot.entries.some(entry => entry.target === hook));
  writeFileSync(join(skill, "SKILL.md"), "Candidate Skill");
  writeFileSync(join(skill, "custom.md"), "Candidate changed file");
  writeFileSync(hook, "Concurrent native hooks must survive rollback");
  restoreUpdateSnapshot(snapshotRoot);
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), source);
  assert.equal(readFileSync(join(skill, "custom.md"), "utf8"), "Custom file before update");
  assert.equal(readFileSync(hook, "utf8"), "Concurrent native hooks must survive rollback");
  assert.equal(JSON.parse(readFileSync(join(config._brain_home, "state", "install.json"), "utf8")).frontends_mode, "none");
});

test("candidate install receives none mode and the exact custom Skill path", () => {
  const bundle = join(root, "candidate.mjs");
  writeFileSync(bundle, "import {writeFileSync} from 'node:fs'; import {join} from 'node:path'; const args=process.argv.slice(2); writeFileSync(join(args[1], 'candidate-args.json'),JSON.stringify(args));");
  installCandidateInstance({ bundle, resources: root }, config, true, "none", skill);
  const args = JSON.parse(readFileSync(join(config._brain_home, "candidate-args.json"), "utf8"));
  assert.deepEqual(args, ["--brain-home", config._brain_home, "install", "--frontends", "none", "--manual-scheduler", "--skill-directory", skill]);
});

test("a mixed native and CLI-only installation snapshots each integration once", async () => {
  const secondWorkspace = join(root, "other-workspace"); mkdirSync(secondWorkspace);
  const second = loadConfig(String(initializeWorkspace(secondWorkspace, { rootsMode: "none" }).brain_home));
  writeFileSync(join(second._brain_home, "state", "install.json"), JSON.stringify({ frontends: ["codex"], frontends_mode: "native", skill_directory: skill }));
  const snapshot = await createUpdateSnapshot(join(root, "mixed-snapshot"), [config, second], candidate, new Map());
  assert.equal(snapshot.entries.filter(entry => entry.target === skill).length, 1);
  assert.ok(snapshot.entries.some(entry => entry.target === join(root, ".codex", "hooks.json")));
  assert.ok(snapshot.entries.some(entry => entry.target === join(root, ".agents", "skills", "business-wiki-oss")));
  assert.equal(snapshot.instances[0]?.frontends_mode, "none");
  assert.equal(snapshot.instances[1]?.frontends_mode, "native");
});

test("additive rollback keeps new evidence while a WAL-aware checkpoint retains the earlier committed view",async()=>{
  const store=new Store(config,{readOnly:false});
  store.initialize();
  const open=store.connect();
  try {
    open.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    const before=await addText(config,store,"before rollback fixture","first","document");
    const snapshotRoot=join(root,"copy-wal");
    const snapshot=await createUpdateSnapshot(snapshotRoot,[config],{...candidate,database_compatibility:"backward-compatible-additive-v1"},
      new Map([[config._brain_home,{platform:"manual"}]]));
    const item=snapshot.entries.find(entry=>entry.target===store.path)!;
    assert.equal(item.strategy,"preserve-compatible-database");
    const later=await addText(config,store,"after update fixture","second","document");
    const saved=new DatabaseSync(item.snapshot,{readOnly:true});
    try {
      assert.ok(saved.prepare("SELECT id FROM sources WHERE id=?").get(before.source_id));
      assert.equal(saved.prepare("SELECT id FROM sources WHERE id=?").get(later.source_id),undefined);
    } finally { saved.close(); }
    restoreUpdateSnapshot(snapshotRoot);
    assert.equal(store.evidenceRecords([before.source_id,later.source_id]).length,2);
  } finally { open.close(); }
});

function absentFrontend() {
  const target=join(config._brain_home,"state","install.json");
  const binary=join(root,"uninstalled-claude");
  const document=JSON.parse(readFileSync(join(config._brain_home,"config.json"),"utf8"));
  document.claude.executable=binary;
  writeFileSync(join(config._brain_home,"config.json"),JSON.stringify(document));
  config=loadConfig(config._brain_home);
  const manifest={format:3,owner:"business-wiki-oss",instance_id:instanceId(config),frontends:["claude"],frontends_mode:"native",scheduler:{platform:"manual"}};
  writeFileSync(target,JSON.stringify(manifest));
  return {target,binary,manifest};
}

test("standalone installs still require every requested CLI even if an old registration exists",async()=>{
  const {target,manifest}=absentFrontend();
  const saved=readFileSync(target,"utf8");
  assert.throws(()=>integrationFrontends(config,"claude"),/not found for: claude/);
  await assert.rejects(installInstance(config,{frontends:"claude",scheduler:"manual"}),/not found for: claude/);
  assert.equal(readFileSync(target,"utf8"),saved);
  assert.deepEqual(installationStatus(config).frontend_status,{configured:manifest.frontends,unavailable:["claude"],refresh_required:[]});
  assert.equal(existsSync(process.env.CLAUDE_CONFIG_DIR!),false);
});

test("a matching update defers a removed CLI, preserves its registration and needs explicit reconnection",async()=>{
  const {target,binary,manifest}=absentFrontend();
  const resources=packageResources();
  const release={resources,bundle:join(resources,"runtime-ts","business-wiki-oss.mjs")};
  const intent=beginUpdateIntent();
  const journal=join(process.env.BUSINESS_WIKI_OSS_MACHINE_HOME!,"update","active.json");
  const mark=(bundle:string)=>writeFileSync(journal,JSON.stringify({phase:"installing",candidate:{resources,bundle}}));
  const refresh=()=>installCandidateInstance(release,config,true,"claude");
  try {
    assert.throws(refresh,/not found for: claude/);
    mark(join(root,"other.mjs"));
    assert.throws(refresh,/not found for: claude/);
    mark(release.bundle);
    for (const override of [{instance_id:"0000000000000000"},{owner:"unmanaged"},{frontends:["traex"]},{frontends_mode:"none"}]) {
      const changed = JSON.stringify({...manifest,...override});
      writeFileSync(target,changed);
      // A different distribution must be rejected before frontend discovery.
      assert.throws(refresh,"owner" in override ? /different Business Wiki installation/ : /not found for: claude/);
      assert.equal(readFileSync(target,"utf8"),changed);
    }
    writeFileSync(target,JSON.stringify(manifest));
    refresh();
    const after=JSON.parse(readFileSync(target,"utf8"));
    assert.deepEqual(after.frontends,["claude"]);
    assert.deepEqual(after.deferred_frontends,["claude"]);
    assert.equal(after.scheduler.platform,"manual");
    assert.deepEqual(after.hooks,[]);
    assert.equal(existsSync(process.env.CLAUDE_CONFIG_DIR!),false);
    writeFileSync(binary,"#!/bin/sh\nexit 1\n",{mode:0o700});
    refresh();
    assert.equal(existsSync(process.env.CLAUDE_CONFIG_DIR!),false);
    assert.deepEqual(installationStatus(config).frontend_status,{configured:["claude"],unavailable:[],refresh_required:["claude"]});
  } finally {
    clearUpdateIntent(intent);
    rmSync(journal,{force:true});
  }
  const restored=await installInstance(config,{frontends:"claude",scheduler:"manual"});
  assert.deepEqual(restored.frontends,["claude"]);
  assert.equal(restored.deferred_frontends,undefined);
  assert.equal(existsSync(join(process.env.CLAUDE_CONFIG_DIR!,"settings.json")),true);
  assert.deepEqual(installationStatus(config).frontend_status,{configured:["claude"],unavailable:[],refresh_required:[]});
});
