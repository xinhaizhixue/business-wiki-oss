import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentRunner } from "../src/agent.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";

for (const exit of [0, 2]) test(`early Agent stdin closure cannot crash the Worker or certify incomplete input (exit ${exit})`, async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-agent-input-"));
  try {
    const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none", agentProvider: "codex" }).brain_home));
    const binary = join(root, "early-agent");
    writeFileSync(binary, `#!${process.execPath}\nimport{closeSync,writeFileSync}from'node:fs';
      const p=process.argv[process.argv.indexOf('--output-last-message')+1];
      ${exit === 0 ? "if(p)writeFileSync(p,JSON.stringify({decision:'noop',risk:'low',reason:'incomplete input must not be accepted',pages:[],issues:[]}));" : "process.stderr.write('fixture provider rejected startup before reading input\\n');"}
      closeSync(0);setTimeout(()=>process.exit(${exit}),40);`, { mode: 0o700 });
    chmodSync(binary, 0o700);
    config.codex = { ...(config.codex as Record<string, unknown>), executable: binary, roles: { extractor: { preferred_models: ["default"] } } };
    config.worker = { agent_timeout_seconds: 5 };
    await assert.rejects(new AgentRunner(config).run("extractor", "complete input ".repeat(160000), "proposal.schema.json"),
      exit === 0 ? /complete prompt was delivered/ : /fixture provider rejected startup/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("legacy TraeX without a plugin_hooks flag still disables hooks and accepts complete input", async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-legacy-traex-"));
  try {
    const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none", agentProvider: "traex" }).brain_home));
    const binary = join(root, "legacy-traex"); const receipt = join(root, "args.json");
    writeFileSync(binary, `#!${process.execPath}\nimport{readFileSync,writeFileSync}from'node:fs';
      const args=process.argv.slice(2);
      if(args.some((a,i)=>a==='--disable'&&args[i+1]==='plugin_hooks')){process.stderr.write('Error: Unknown feature flag: plugin_hooks');process.exit(1);}
      const input=readFileSync(0,'utf8');writeFileSync(${JSON.stringify(receipt)},JSON.stringify({args,input}));
      writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({decision:'noop',risk:'low',reason:'complete recorded input',pages:[],issues:[]}));`, { mode: 0o700 });
    config.traex = { executable: binary, roles: { extractor: { preferred_models: [] } } };
    config.worker = { agent_timeout_seconds: 5 };
    const result = await new AgentRunner(config).run("extractor", "the complete event", "proposal.schema.json", { sensitive: true });
    assert.equal(result.decision, "noop");
    const recorded = JSON.parse(readFileSync(receipt, "utf8")) as { args: string[]; input: string };
    assert.ok(recorded.input.includes("the complete event"));
    assert.ok(recorded.input.indexOf("the complete event") < recorded.input.indexOf("<output_schema>"));
    const contract = JSON.parse(recorded.input.split("<output_schema>\n")[1]!.split("\n</output_schema>")[0]!);
    assert.ok(contract.properties.pages.items.properties.applicability.required.includes("excluded_subjects"));
    for (const name of ["hooks", "plugins", "apps", "multi_agent"]) assert.ok(recorded.args.some((arg, i) => arg === "--disable" && recorded.args[i + 1] === name));
    assert.ok(recorded.args.some((arg, i) => arg === "--config" && recorded.args[i + 1] === "features.plugin_hooks=false"));
    assert.equal(recorded.args.includes("--ignore-user-config"), false);
    assert.equal(recorded.args.includes("--model"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
