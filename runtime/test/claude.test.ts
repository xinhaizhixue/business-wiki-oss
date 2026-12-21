import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.js";
import { importEventSpool } from "../src/spool.js";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { Ajv } from "ajv";
import { packageResource } from "../src/assets.js";
import { claudeResponseSchema, AgentRunner } from "../src/agent.js";
import { agentInputPrompt } from "../src/agent-output.js";
import { agentModelSelection, setAgentEnvironmentVariable, resolveAgentEnvironment } from "../src/agent-settings.js";
import { agentStatus, installHooks, uninstallHooks, integrationFrontends, configureClaudeDesktop, claudeDesktopConfigPath } from "../src/installer.js";

test("Claude structured runner isolates tools, forwards models/images, and validates provider envelopes", async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-claude-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    mkdirSync(process.env.CLAUDE_CONFIG_DIR);
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, "settings.json"), JSON.stringify({model:"test-model",env:{ANTHROPIC_AUTH_TOKEN:"never-log"}}));
    initializeWorkspace(root, {rootsMode:"none",agentProvider:"claude"});
    const config = loadConfig(join(root, ".business-wiki-oss"));
    const binary = join(root, "claude-fake");
    writeFileSync(binary, `#!/usr/bin/env node
import {readFileSync} from 'node:fs';
const args=process.argv.slice(2);const input=readFileSync(0,'utf8');
if(args.includes('--input-format')) {
  if(args[args.indexOf('--output-format')+1]!=='stream-json'||!args.includes('--verbose')) process.exit(2);
  console.log(JSON.stringify({type:'system',subtype:'init'}));
}
if(input.includes('\\n\\nerror\\n\\nReturn exactly')) console.log(JSON.stringify({type:'result',subtype:'error_max_turns',is_error:true}));
else if(input.includes('\\n\\nmissing\\n\\nReturn exactly')) console.log(JSON.stringify({type:'result',subtype:'success',result:'{"ok":true}'}));
else console.log(JSON.stringify({type:'result',subtype:'success',structured_output:{args,input,internal:process.env.BUSINESS_WIKI_OSS_BRAIN_INTERNAL,scope:process.env.WIKI_TEST_SCOPE}}));
`, {mode:0o700});
    config.claude = {executable:binary};
    config.worker = {agent_timeout_seconds:5};
    writeFileSync(join(config._brain_home,"schema","claude-test.json"), '{}');
    assert.equal(agentStatus(config).selected,"claude");
    assert.deepEqual(integrationFrontends(config,"claude"),["claude"]);
    assert.equal(agentModelSelection(config,"claude","doctor").effective_model,"test-model");
    setAgentEnvironmentVariable(config,"claude","WIKI_TEST_SCOPE","claude-only",false);
    assert.equal((await resolveAgentEnvironment(config,"codex")).environment.WIKI_TEST_SCOPE,undefined);
    const runner = new AgentRunner(config);
    const result = await runner.run("doctor","hello","claude-test.json");
    const args = result.args as string[];
    assert.equal(args[args.indexOf("--tools")+1],"");
    for(const flag of ["--safe-mode","--strict-mcp-config","--no-session-persistence","--disable-slash-commands"]) assert.ok(args.includes(flag));
    assert.equal(args[args.indexOf("--model")+1],"test-model");
    assert.equal(args[args.indexOf("--setting-sources")+1],"user");
    assert.equal(result.internal,"1");
    assert.equal(result.scope,"claude-only");
    const image=join(root,"test.png");writeFileSync(image,Buffer.from([137,80,78,71,13,10,26,10]));
    const vision=await runner.run("vision","describe","claude-test.json",{images:[image]});
    const imageArgs=vision.args as string[];
    assert.equal(imageArgs[imageArgs.indexOf("--output-format")+1],"stream-json");
    const content=JSON.parse(String(vision.input)).message.content;
    assert.equal(content[1].source.media_type,"image/png");
    assert.equal(content[0].text,agentInputPrompt(config,"describe","claude-test.json"));
    await assert.rejects(runner.run("doctor","error","claude-test.json"),/error_max_turns/);
    await assert.rejects(runner.run("doctor","missing","claude-test.json"),/required structured JSON/);
  } finally {
    if(previous===undefined) delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=previous;
    rmSync(root,{recursive:true,force:true});
  }
});

test("Claude hooks and Desktop MCP preserve unrelated settings and are idempotent", async () => {
  const root=mkdtempSync(join(tmpdir(),"wiki-claude-install-"));
  const oldHome=process.env.HOME, oldClaude=process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.HOME=join(root,"home");delete process.env.CLAUDE_CONFIG_DIR;
    mkdirSync(join(process.env.HOME,".claude"),{recursive:true});
    initializeWorkspace(root,{rootsMode:"none"});
    const config=loadConfig(join(root,".business-wiki-oss"));
    const path=join(process.env.HOME,".claude","settings.json");
    const unrelated={permissions:{defaultMode:"plan"},env:{EXAMPLE:"preserved"},hooks:{Stop:[{matcher:"",hooks:[{type:"command",command:"echo unrelated"}]}]}};
    writeFileSync(path,JSON.stringify(unrelated));
    assert.equal((await installHooks(config,"claude")).trust_required,false);
    assert.equal((await installHooks(config,"claude")).changed,false);
    let document=JSON.parse(readFileSync(path,"utf8"));
    assert.deepEqual(document.env,unrelated.env);assert.deepEqual(document.permissions,unrelated.permissions);
    for(const name of ["Stop","SessionEnd","UserPromptSubmit"]){
      const commands=document.hooks[name].flatMap((entry:{hooks:unknown[]})=>entry.hooks);
      assert.equal(commands.filter((hook:{command:string})=>hook.command.includes("--agent claude")).length,1);
    }
    uninstallHooks("claude");document=JSON.parse(readFileSync(path,"utf8"));
    assert.deepEqual(document.hooks.Stop,unrelated.hooks.Stop);
    if(process.platform==="darwin") {
      const target=claudeDesktopConfigPath()!;mkdirSync(join(process.env.HOME,"Library","Application Support","Claude"),{recursive:true});
      writeFileSync(target,JSON.stringify({preferences:{theme:"dark"},mcpServers:{other:{command:"other"}}}));
      const first=configureClaudeDesktop(config);assert.equal(first.changed,true);
      assert.equal(configureClaudeDesktop(config).changed,false);
      document=JSON.parse(readFileSync(target,"utf8"));
      assert.deepEqual(document.preferences,{theme:"dark"});assert.deepEqual(document.mcpServers.other,{command:"other"});
      assert.ok(document.mcpServers[String(first.name)].args.includes("--registered-cwd"));
      configureClaudeDesktop(config,true);assert.equal(JSON.parse(readFileSync(target,"utf8")).mcpServers[String(first.name)],undefined);
    }
    assert.ok(!existsSync(join(root,".business-wiki-oss","state","install.json")));
  }finally{
    if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;
    if(oldClaude===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=oldClaude;
    rmSync(root,{recursive:true,force:true});
  }
});

test("Claude hook events retain source identity, redact secrets and suppress internal work", () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-claude-hook-"));
  try {
    initializeWorkspace(root, { rootsMode: "none" });
    const brain = join(root, ".business-wiki-oss");
    const config = loadConfig(brain);
    const registry = join(root, "instances.json");
    writeFileSync(registry, JSON.stringify({version:1,instances:[{active:true,instance_id:"test",workspace_root:root,brain_home:brain}]}), {mode:0o600});
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const invoke = (internal: string) => spawnSync(process.execPath,[cli,"hook","--event","Stop","--agent","claude"],{
      cwd:root, encoding:"utf8", env:{...process.env,BUSINESS_WIKI_OSS_REGISTRY:registry,BUSINESS_WIKI_OSS_BRAIN_INTERNAL:internal},
      input:JSON.stringify({cwd:root,session_id:"claude-session",last_assistant_message:"The design was reviewed.",authorization:"private-token"}),
    });
    assert.equal(invoke("1").status,0);
    const store=new Store(config,{readOnly:false});store.initialize();
    assert.equal(importEventSpool(config,store).inserted,0);
    assert.equal(invoke("0").status,0);
    assert.equal(importEventSpool(config,store).inserted,1);
    const database=new DatabaseSync(join(brain,"state","wiki.db"));
    const row=database.prepare("SELECT id FROM events").get() as {id:string};database.close();
    const evidence=store.evidenceRecords([row.id])[0]!;
    assert.equal(evidence.original_uri,"claude-session://claude-session");
    assert.match(String(evidence.text),/The design was reviewed/);
    assert.ok(!String(evidence.text).includes("private-token"));
  } finally {rmSync(root,{recursive:true,force:true});}
});

test("every packaged Claude schema compiles under the CLI draft-07 validator without changing canonical schemas", () => {
  const ajv = new Ajv({strict:false});
  const directory = packageResource("schema");
  for (const name of readdirSync(directory).filter((name) => name.endsWith(".json"))) {
    const canonical = JSON.parse(readFileSync(join(directory,name),"utf8"));
    const transformed = claudeResponseSchema(canonical);
    assert.equal(canonical.$schema,"https://json-schema.org/draft/2020-12/schema");
    assert.equal(transformed.$schema,"http://json-schema.org/draft-07/schema#");
    assert.doesNotThrow(() => ajv.compile(transformed),name);
    const {$schema:oldDialect,...oldBody}=canonical;
    const {$schema:newDialect,...newBody}=transformed;
    assert.deepEqual(newBody,oldBody);
  }
});
