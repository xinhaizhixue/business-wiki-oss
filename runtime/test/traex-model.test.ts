import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { AgentInvocationFailure, AgentRunner, providerCircuitStatus } from "../src/agent.js";
import { AgentBudgetExhausted, withAgentBudget } from "../src/agent-budget.js";
import { agentInputPrompt } from "../src/agent-output.js";
import { agentModelSelection, agentModelStatus } from "../src/agent-settings.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { inheritedTraexModel, rejectedTraexModel } from "../src/traex-model.js";

const alias = "library/night-sky";
const provider = "sample";
const row = {
  model_provider_id: provider, description: "Sky Reader · " + alias, slug: "night-2026",
  visibility: "list", supported_in_api: true, used_fallback_model_metadata: false,
};
const message = (name: string) => "Error: thread/start: thread/start failed: model \x60" + name +
  "\x60 is unavailable because its metadata could not be resolved (code -32600)";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "wiki-model-"));
  const home = join(dir, "client");
  const before = process.env.TRAE_HOME;
  process.env.TRAE_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = before;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(home, "cli"), { recursive: true });
  const file = join(home, "traecli.toml");
  const toml = 'model = "' + alias + '"\nmodel_provider = "' + provider + '"\n';
  writeFileSync(file, toml);
  const catalog = join(home, "cli", "models_cache.json");
  const set = (...models: unknown[]) => writeFileSync(catalog, JSON.stringify({ models }), { mode: 0o600 });
  const brain = String(initializeWorkspace(dir, { rootsMode: "none" }).brain_home);
  const config = loadConfig(brain);
  const exe = join(dir, "stub");
  const history = join(dir, "history");
  Object.assign(config, { agent: { provider: "traex" }, traex: { executable: exe, output_validation_retries: 0 } });
  function program(body: string) {
    const code = [
      "#!" + process.execPath, 'const fs = require("node:fs"), args = process.argv.slice(2);',
      'const input = fs.readFileSync(0, "utf8");',
      'const model = args.includes("--model") ? args[args.indexOf("--model")+1] : "default";',
      'const target = args[args.indexOf("--output-last-message")+1];',
      "const catalog = " + JSON.stringify(catalog) + ";",
      "const file = " + JSON.stringify(file) + ";",
      "const updated = " + JSON.stringify(JSON.stringify({ models: [{ ...row, slug: "night-2027" }] })) + ";",
      "fs.appendFileSync(" + JSON.stringify(history) + ",JSON.stringify({args,model,input})+'\\n');",
      body,
    ].join("\n");
    writeFileSync(exe, code, { mode: 0o700 });
  }
  const calls = () => readFileSync(history, "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as { model: string; args: string[]; input: string });
  const logs = () => readdirSync(join(brain, "logs")).filter(k => k.endsWith(".json"))
    .map(k => JSON.parse(readFileSync(join(brain, "logs", k), "utf8")));
  const runner = new AgentRunner(config);
  const run = (beforeAttempt?: () => void) => runner.run("vision", "fixture", "probe.schema.json", {
    fresh: true, ...(beforeAttempt ? { beforeAttempt } : {}), images: [join(dir, "star.png")],
    validate: value => assert.equal(value.ok, true),
  });
  return { file, catalog, config, toml, set, program, run, calls, logs };
}

test("TraeX inherits precisely the configured alias on the same provider and keeps explicit choices", t => {
  const f = fixture(t);
  f.set({ ...row, slug: "other-route", model_provider_id: "another" }, row);
  const selection = () => agentModelSelection(f.config, "traex", "vision");
  const initial = selection();
  assert.equal(initial.mode, "inherit");
  assert.equal(initial.source, "user-config");
  assert.equal(initial.effective_model, alias);
  assert.deepEqual(initial.candidates, [row.slug]);
  assert.equal(agentModelStatus(f.config, "traex").catalog_model, row.slug);
  Object.assign(f.config, { traex: { roles: { vision: { preferred_models: ["role-choice"] } } } });
  assert.deepEqual(selection().candidates, ["role-choice"]);
  Object.assign(f.config, { agent: { models: { traex: { mode: "explicit", model: alias } } } });
  assert.deepEqual(selection().candidates, [alias]);
  assert.equal(readFileSync(f.file, "utf8"), f.toml);
});

test("TraeX does not infer a model from partial, foreign, ambiguous, hidden, or unsafe entries", t => {
  const f = fixture(t);
  const resolve = () => inheritedTraexModel(f.file, alias, provider);
  assert.equal(resolve(), undefined);
  for (const models of [
    [], [null], [{ ...row, model_provider_id: "another" }], [row, { ...row, slug: "ambiguous" }],
    [row, { ...row, slug: alias, description: "Direct ID" }], [row, { ...row, model_provider_id: "another" }],
    [{ ...row, visibility: "hide" }], [{ ...row, supported_in_api: false }],
    [{ ...row, used_fallback_model_metadata: true }], [{ ...row, description: "Prefix " + alias }],
    [{ ...row, description: row.description + "-extended" }], [{ ...row, description: "a\n" + row.description }],
    [{ ...row, slug: "--config" }], [{ ...row, slug: "default" }], [{ ...row, slug: "bad name" }],
  ]) {
    f.set(...models);
    assert.equal(resolve(), undefined);
  }
  writeFileSync(f.catalog, "{");
  assert.equal(resolve(), undefined);
  f.set(row);
  chmodSync(f.catalog, 0o666);
  assert.equal(resolve(), undefined);
  chmodSync(f.catalog, 0o600);
  assert.equal(resolve(), row.slug);
  writeFileSync(f.file, f.toml + 'profile = "work"\n');
  assert.equal(resolve(), undefined);
  writeFileSync(f.file, f.toml);
  rmSync(f.catalog);
  symlinkSync(f.file, f.catalog);
  assert.equal(resolve(), undefined);
  assert.equal(rejectedTraexModel(message(alias), alias), true);
  assert.equal(rejectedTraexModel(message(alias), "another"), false);
  assert.equal(rejectedTraexModel("untrusted " + message(alias), alias), false);
  assert.equal(rejectedTraexModel("thread/start: access denied", alias), false);
});

const success = 'fs.writeFileSync(target, JSON.stringify({ok:true,message:"accepted"}));';
const refresh = (name: string) => 'fs.writeFileSync(catalog, updated); console.error(' + JSON.stringify(message(name)) + '); process.exit(1);';

test("TraeX uses the catalog ID on the first call, retains isolation, images and the requested alias", async t => {
  const f = fixture(t);
  f.set(row);
  f.program(success);
  await f.run();
  const [call] = f.calls();
  assert.equal(f.calls().length, 1);
  assert.equal(call!.model, row.slug);
  assert.ok(call!.args.includes("--image"));
  assert.ok(call!.args.includes("--ignore-rules"));
  assert.ok(call!.args.includes("--ephemeral"));
  assert.ok(call!.args.includes("read-only"));
  assert.ok(!call!.args.some(s => s.startsWith("model_provider")));
  assert.equal(existsSync(call!.args[call!.args.indexOf("-C") + 1]!), false);
  const [receipt] = f.logs();
  assert.equal(receipt.model_alias, alias);
  assert.equal(receipt.model, row.slug);
  assert.equal(receipt.backend_model, null);
  assert.equal(receipt.validation_status, "passed");
  assert.equal(readFileSync(f.file, "utf8"), f.toml);
});

for (const warm of [false, true]) {
  test("TraeX retries one rejected start when the native catalog " + (warm ? "rotates" : "first appears"), async t => {
    const f = fixture(t);
    if (warm) f.set(row);
    f.program('if(model !== "night-2027") {' + refresh(warm ? row.slug : alias) + '}\n' + success);
    let checks = 0;
    await withAgentBudget(Date.now() + 60_000, 2, async budget => {
      await f.run(() => { checks++; });
      assert.equal(budget.calls, 2);
    });
    assert.equal(checks, 2);
    assert.deepEqual(f.calls().map(v => v.model), [warm ? row.slug : "default", "night-2027"]);
    const original = agentInputPrompt(f.config, "fixture", "probe.schema.json");
    assert.match(original, /\nfixture\n/);
    assert.deepEqual(f.calls().map(v => v.input), [original, original]);
    assert.deepEqual(f.logs().map(v => v.validation_status).sort(), ["not-run", "passed"]);
    assert.equal((providerCircuitStatus(f.config).traex as { status: string }).status, "available");
  });
}

test("TraeX metadata recovery observes the original provider budget and cannot launch an extra request", async t => {
  const f = fixture(t);
  f.program(refresh(alias));
  await assert.rejects(withAgentBudget(Date.now() + 60_000, 1, () => f.run()), AgentBudgetExhausted);
  assert.deepEqual(f.calls().map(x => x.model), ["default"]);
});

test("TraeX never retries a metadata message from a started thread or a changed user configuration", async t => {
  for (const before of ['console.log("thread.started");', 'fs.writeFileSync(target, "{}");', 'fs.writeFileSync(file, "");']) {
    const f = fixture(t);
    f.program(before + refresh(alias));
    await assert.rejects(f.run(), AgentInvocationFailure);
    assert.deepEqual(f.calls().map(x => x.model), ["default"]);
    assert.equal((providerCircuitStatus(f.config).traex as { status: string }).status, "cooling-down");
  }
});

test("TraeX leaves user pins and unchanged missing metadata to the ordinary cooldown", async t => {
  for (const pin of [true, false]) {
    const f = fixture(t);
    if (pin) Object.assign(f.config, { agent: { provider: "traex", models: { traex: { mode: "explicit", model: alias } } } });
    f.program(pin ? refresh(alias) : 'console.error(' + JSON.stringify(message(alias)) + '); process.exit(1);');
    await assert.rejects(f.run(), AgentInvocationFailure);
    assert.deepEqual(f.calls().map(v => v.model), [pin ? alias : "default"]);
    assert.equal((providerCircuitStatus(f.config).traex as { category: string }).category, "model-unavailable");
  }
});

test("TraeX cannot retry a second ID rotation or bypass revocation", async t => {
  for (const revoke of [false, true]) {
    const f = fixture(t);
    let count = 0;
    f.program('if(model === "default") {' + refresh(alias) + '}\n' +
      'fs.writeFileSync(catalog,updated.replace("night-2027","night-2028"));' +
      'console.error(' + JSON.stringify(message("night-2027")) + '); process.exit(1);');
    const run = f.run(() => { if (++count === 2 && revoke) throw new Error("revoked"); });
    if (revoke) await assert.rejects(run, /revoked/);
    else await assert.rejects(run, AgentInvocationFailure);
    assert.equal(count, 2);
    assert.deepEqual(f.calls().map(v => v.model), revoke ? ["default"] : ["default", "night-2027"]);
  }
});
