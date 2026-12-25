import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { distributionHome, distributionRegistry } from "../src/distribution.js";
import { installInstance, installMachineLauncher, uninstallInstance } from "../src/installer.js";
import { activeInstances } from "../src/registry.js";
import { installScheduler, schedulerArtifacts, schedulerNames, uninstallScheduler } from "../src/scheduler.js";

function isolate(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wiki-ownership-"));
  const old = { ...process.env };
  const home = join(root, "tester");
  const bin = join(root, "commands");
  for (const directory of [home, bin]) mkdirSync(directory, { mode: 0o700 });
  Object.assign(process.env, {
    PATH: bin + ":" + old.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    BUSINESS_WIKI_OSS_MACHINE_HOME: join(home, "managed"),
    BUSINESS_WIKI_OSS_REGISTRY: join(home, "managed", "instances.json"),
    BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0",
  });
  const log = join(root, "scheduler.log");
  for (const name of ["systemctl", "launchctl"])
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`, { mode: 0o700 });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { mode: 0o700 });
    const config = loadConfig(String(initializeWorkspace(dir, { rootsMode: "none" }).brain_home));
    config.claude = { executable: process.execPath };
    return config;
  };
  return { home, root, bin, log, workspace };
}

test("one frontend can be shared without enabling capture in CLI-only workspaces", async t => {
  const { home, workspace, log } = isolate(t);
  const a = workspace("One"), b = workspace("Second"), c = workspace("CLI only");
  const hooks = join(home, ".claude", "settings.json");
  const guide = join(home, ".claude", "skills", "business-wiki-oss", "SKILL.md");
  const unowned = 'printf "%s" "business-wiki-oss hook --event UserPromptSubmit"';
  mkdirSync(dirname(hooks), { recursive: true });
  const existing = { hooks: { UserPromptSubmit: [{ hooks: [{ type:"command", command:unowned }] }] } };
  writeFileSync(hooks, JSON.stringify(existing), { mode: 0o600 });
  for (const w of [a,b]) await installInstance(w, { scheduler: "manual", frontends: "claude" });
  await installInstance(c, { scheduler: "manual", frontends: "none" });
  for (const config of [a, b]) {
    const manifest = JSON.parse(readFileSync(join(config._brain_home, "state", "install.json"), "utf8"));
    const skill = manifest.skills.find((item: { target: string }) => item.target === dirname(guide));
    assert.equal(skill.source, join(home, "managed", "runtime", "resources", "skill"));
    assert.deepEqual(readFileSync(join(skill.source, "SKILL.md")), readFileSync(guide));
  }
  const command = JSON.parse(readFileSync(hooks,"utf8")).hooks.UserPromptSubmit[1].hooks[0].command;
  assert.match(command,/ --agent claude --managed$/);
  for (const w of [a,c]) {
    const result = spawnSync("/bin/sh", ["-c", command], { cwd: w._workspace_root,
      input: JSON.stringify({ cwd:w._workspace_root, session_id:"sample", prompt:"Check the paper stock" }), encoding:"utf8" });
    assert.equal(result.status,0,result.stderr);
    assert.equal(readdirSync(join(w._brain_home,"state","event-spool")).filter(name=>name.endsWith(".json")).length, w===a?1:0);
  }
  await uninstallInstance(a);
  assert.ok(existsSync(guide));
  assert.equal(JSON.parse(readFileSync(hooks,"utf8")).hooks.UserPromptSubmit[1].hooks[0].command,command);
  await uninstallInstance(b);
  assert.equal(existsSync(guide),false);
  const after = readFileSync(hooks,"utf8");
  assert.deepEqual(JSON.parse(after).hooks.UserPromptSubmit, existing.hooks.UserPromptSubmit);
  await uninstallInstance(c);
  assert.equal(readFileSync(hooks,"utf8"),after);
  assert.equal(existsSync(log),false,"manual lifecycle must not contact the service manager");
});

test("distribution mismatch, symlink and inherited launcher paths cannot redirect an install", t => {
  const { root, home } = isolate(t);
  const foreign = join(home,".config","business-wiki");
  mkdirSync(foreign, {recursive:true, mode:0o700});
  const alias = join(root,"alias");
  symlinkSync(foreign,alias);
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(alias,"nested");
  assert.throws(distributionHome,/different Business Wiki/);
  process.env.BUSINESS_WIKI_OSS_REGISTRY = join(alias,"registry.json");
  assert.throws(distributionRegistry,/different Business Wiki/);
  assert.deepEqual(readdirSync(foreign),[]);
  const owned = join(home,"new");
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = owned;
  mkdirSync(join(root,"runtime-ts"));
  writeFileSync(join(root,"runtime-ts","runtime-build.json"),'{"distribution":"unrelated"}');
  assert.throws(()=>installMachineLauncher({ resources:root }),/another distribution/);
  assert.ok(!existsSync(owned));
  const wrong = join(root,"new-space");
  mkdirSync(join(wrong,".business-wiki-oss"),{recursive:true,mode:0o700});
  const file = join(wrong,".business-wiki-oss","config.json");
  const content = '{"version":2,"distribution":"unrelated"}';
  writeFileSync(file,content,{mode:0o600});
  assert.throws(()=>initializeWorkspace(wrong),/different Business Wiki/);
  assert.equal(readFileSync(file,"utf8"),content);
  assert.deepEqual(readdirSync(dirname(file)),["config.json"]);
});

test("managed jobs reject unowned, changed or redirected files before touching other integrations", async t => {
  const { workspace, home, bin, log, root } = isolate(t);
  const config = workspace("managed");
  const names = schedulerNames(config);
  const launchd = process.platform === "darwin";
  const directory = launchd ? join(home, "Library", "LaunchAgents") : join(home, ".config", "systemd", "user");
  const target = join(directory, launchd ? names.label + ".plist" : names.timer!);
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o755);
  const options = { scheduler: "managed", frontends: "none" } as const;
  writeFileSync(target, "foreign task", { mode: 0o600 });
  await assert.rejects(installInstance(config, options), /unowned scheduler/);
  assert.equal(readFileSync(target, "utf8"), "foreign task");
  rmSync(target);
  symlinkSync(join(root, "dangling"), target);
  await assert.rejects(installInstance(config, options), /unsafe scheduler/);
  assert.equal(existsSync(log), false);
  assert.deepEqual(activeInstances(), []);
  rmSync(target);
  const command = join(bin, launchd ? "launchctl" : "systemctl");
  writeFileSync(command, '#!/bin/sh\necho "$@" >> "$HOME/calls"\nexit 0\n');
  const calls = join(home, "calls");
  const receipt = join(config._brain_home, "state", "scheduler.json");
  await installInstance(config, options);
  assert.equal(statSync(directory).mode & 0o777, 0o755);
  const owned = readFileSync(target);
  const original = readFileSync(receipt, "utf8");
  const commands = readFileSync(calls, "utf8");
  assert.doesNotMatch(commands, /bootout|disable/);
  writeFileSync(target, "local changes");
  await assert.rejects(installInstance(config, options), /scheduler file changed/);
  await assert.rejects(uninstallInstance(config), /scheduler file changed/);
  assert.equal(activeInstances().length, 1);
  assert.equal(readFileSync(target, "utf8"), "local changes");
  writeFileSync(target, owned);
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(original), label: "other", directory: root }));
  assert.throws(() => uninstallScheduler(config), /unrelated scheduler/);
  assert.equal(readFileSync(calls, "utf8"), commands);
  writeFileSync(receipt, original);
  installScheduler(config);
  await uninstallInstance(config);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(receipt), false);
  assert.deepEqual(activeInstances(), []);
});

test("a rejected activation removes newly created jobs and restores a previous managed installation on retry", async t => {
  const { workspace, home, bin } = isolate(t);
  const config = workspace("activation");
  const names = schedulerNames(config);
  const launchd = process.platform === "darwin";
  const directory = launchd ? join(home, "Library", "LaunchAgents") : join(home, ".config", "systemd", "user");
  const targets = (launchd ? [names.label + ".plist"] : [names.timer!, names.path!, names.service!]).map(file => join(directory, file));
  writeFileSync(join(bin, launchd ? "launchctl" : "systemctl"), `#!/bin/sh
case "$*" in
  bootstrap*|"--user enable "*)
    if [ -e "$HOME/reject" ]; then rm "$HOME/reject"; exit 7; fi ;;
esac
exit 0
`);
  const options = { scheduler: "managed", frontends: "none" } as const;
  const receipt = join(config._brain_home, "state", "scheduler.json");
  writeFileSync(join(home, "reject"), "once");
  await assert.rejects(installInstance(config, options), /failed/);
  assert.deepEqual(activeInstances(), []);
  assert.equal(existsSync(receipt), false);
  for (const path of targets) assert.equal(existsSync(path), false);
  await installInstance(config, options);
  const before = [receipt, ...targets].map(path => readFileSync(path));
  writeFileSync(join(home, "reject"), "once");
  await assert.rejects(installInstance(config, options), /failed/);
  assert.deepEqual([receipt, ...targets].map(path => readFileSync(path)), before);
  assert.equal(activeInstances().length, 1);
  await uninstallInstance(config);
  assert.deepEqual(activeInstances(), []);
});

test("systemd paths with spaces, percent specifiers and shell variables stay a single executable", t => {
  const { workspace, log } = isolate(t);
  const config = workspace("Book space %u $TITLE");
  const artifacts = schedulerArtifacts(config) as {names:{service:string},systemd: Record<string,string>};
  const unit = artifacts.systemd[artifacts.names.service]!;
  assert.ok(unit.includes('ExecStart=:"'+config._brain_home.replaceAll("%","%%")+'/bin/brainctl" work --receipt'));
  assert.ok(unit.includes("WorkingDirectory="+config._workspace_root.replaceAll("%","%%")));
  const file = join(config._brain_home,"state","scheduler.json");
  writeFileSync(file,JSON.stringify({owner:"different",instance_id:config.instance_id,platform:"launchd"}));
  assert.throws(()=>uninstallScheduler(config),/unrelated scheduler/);
  assert.ok(existsSync(file)); assert.ok(!existsSync(log));
});

test("package import and init leave native integrations alone and accept legacy repositories", t => {
  const { root, home, log } = isolate(t);
  const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));
  const load = spawnSync(process.execPath, ["--input-type=module","-e",`await import(${JSON.stringify(entry)})`], {cwd:root,encoding:"utf8"});
  assert.equal(load.status,0,load.stderr);
  const instance = join(root, ".business-wiki-oss");
  mkdirSync(instance,{mode:0o700});
  writeFileSync(join(instance,"config.json"),JSON.stringify({version:1,workspace_root:"..",repositories:[{path:".",id:"old"}]}),{mode:0o600});
  initializeWorkspace(root);
  assert.deepEqual(loadConfig(instance).repositories,[{path:".",id:"old"}]);
  assert.deepEqual(readdirSync(home),[]);
  assert.equal(existsSync(log),false);
});
