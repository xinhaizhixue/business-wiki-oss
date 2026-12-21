import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { addText } from "../src/ingest.js";
import { Store } from "../src/store.js";

test("maintenance uses an explicitly selected configured adapter without changing instance or native model settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-maintenance-adapter-"));
  try {
    const brain = String(initializeWorkspace(root, { rootsMode: "none", agentProvider: "traex" }).brain_home);
    const bad = join(root, "unexpected-traex"), marker = join(root, "unexpected-call"), binary = join(root, "configured-codex"), calls = join(root, "calls.jsonl");
    writeFileSync(bad, `#!${process.execPath}\nimport{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'unexpected');process.exit(2);`, { mode: 0o700 });
    writeFileSync(binary, `#!${process.execPath}\nimport{readFileSync,writeFileSync,appendFileSync}from'node:fs';
      const args=process.argv.slice(2),prompt=readFileSync(0,'utf8');appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
      let value={decision:'noop',risk:'low',reason:'The supplied complete fixture adds no reusable information.',pages:[],issues:[]};
      if(prompt.includes('output contract (analysis.schema.json)'))value={summary:'No reusable memory in the complete fixture.',risk:'low',durable_items:[],existing_pages_to_update:[],contradictions:[],ignored_material:['transient fixture']};
      else if(prompt.includes('output contract (event-triage.schema.json)')){const packet=JSON.parse(prompt.split('<event_packet>\\n')[1].split('\\n</event_packet>')[0]);value={decisions:packet.groups.map(g=>({group_id:g.group_id,decision:'no_durable_change',reason:'Complete transient fixture only.'}))};}
      else if(prompt.includes('output contract (review.schema.json)'))value={verdict:'accept',reason:'Complete fixture independently reviewed.',unsupported_claims:[],conflicts:[],required_actions:[]};
      writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(value));`, { mode: 0o700 });
    const path = join(brain, "config.json"); const document = JSON.parse(readFileSync(path, "utf8"));
    document.agent = { provider: "traex" }; document.traex = { executable: bad };
    document.codex = { executable: binary, roles: Object.fromEntries(["investigator", "extractor", "skeptic", "adjudicator"].map(role => [role, { preferred_models: ["configured-fixture"] }])) };
    writeFileSync(path, JSON.stringify(document)); const original = readFileSync(path);
    const config = loadConfig(brain), store = new Store(config, { readOnly: false }); store.initialize();
    const source = await addText(config, store, "A temporary progress note.", "Transient fixture", "chat-record");
    store.importSpooledEvent({ id: "evt-maintenance-adapter", event_type: "UserPromptSubmit", cwd: root, session_id: "fixture", payload: { prompt: "Continue" }, priority: 1, created_at: "2020-01-01T00:00:00Z" });
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const run = (args: string[]) => {
      const result = spawnSync(process.execPath, [cli, "--brain-home", brain, ...args, "--provider", "codex"], { cwd: root, encoding: "utf8", env: { ...process.env, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" }, timeout: 30000 });
      assert.equal(result.status, 0, result.stderr); const value = JSON.parse(result.stdout); assert.equal(value.requested_provider, "codex"); return value;
    };
    assert.equal(run(["coverage", "backfill", "--source", source.source_id, "--max-windows", "1"]).complete, true);
    assert.equal(run(["queue", "triage", "--run", "--apply"]).noop_applied, 1);
    assert.equal(run(["queue", "compile", "--run"]).selected, 0);
    assert.deepEqual(readFileSync(path), original); assert.equal(existsSync(marker), false);
    const recorded = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    assert.ok(recorded.length >= 4);
    for (const args of recorded) { assert.equal(args[args.indexOf("--model") + 1], "configured-fixture"); assert.ok(args.includes("--ignore-user-config")); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
