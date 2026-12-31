import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { AgentInvocationFailure, AgentProvidersCoolingDown, AgentRunner, providerCircuitStatus, providers } from "../src/agent.js";
import { initializeWorkspace, refreshInstance } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { setAgentProvider } from "../src/installer.js";
import { Pipeline } from "../src/pipeline.js";
import { addText } from "../src/ingest.js";
import { ValidationError } from "../src/validation.js";
import { workerReceipt } from "../src/worker-receipt.js";
import { providerFailureBreakdown, providerFailureCategory, queueFailureCategory, queueSchedule } from "../src/retry-policy.js";
import { Store } from "../src/store.js";

test("pinning a missing adapter changes only background policy, survives refresh, never launches a fallback", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-pinned-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brain = String(initializeWorkspace(root, { rootsMode: "none" }).brain_home);
  const path = join(brain, "config.json"),
    manifest = join(brain, "state", "install.json");
  const binary = join(root, "fixture"),
    unexpected = join(root, "fallback"),
    marker = join(root, "unexpected");
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  cfg.traex = { executable: binary, output_validation_retries: 0 };
  cfg.codex = cfg.claude = { executable: unexpected };
  cfg.worker = { agent_timeout_seconds: 15, max_attempts: 1 };
  writeFileSync(path, JSON.stringify(cfg));
  writeFileSync(manifest, '{"frontends":["codex","claude"],"scheduler":{"platform":"manual"}}');
  const original = readFileSync(manifest);
  writeFileSync(
    unexpected,
    `#!${process.execPath}\nrequire("fs").writeFileSync(${JSON.stringify(marker)},"called");process.exit(2)`,
    { mode: 0o700 },
  );
  const status = await setAgentProvider(loadConfig(brain), "traex");
  assert.equal(status.fallback_allowed, false);
  assert.equal(status.selected, null);
  assert.equal(status.scheduler_reconfigured, false);
  assert.deepEqual(readFileSync(manifest), original);
  cfg.agent.provider = "traex";
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), cfg);
  refreshInstance(loadConfig(brain));
  const config = loadConfig(brain);
  assert.deepEqual(providers(config), ["traex"]);
  const runner = new AgentRunner(config);
  // The authentication, image and invalid-output fixtures must get time to
  // start Node even when other test files are launching processes in parallel.
  const timeoutRunner = new AgentRunner({ ...config, worker: { ...cfg.worker, agent_timeout_seconds: 3 } });
  const run = (agent = runner) =>
    agent.run("vision", "test", "probe.schema.json", {
      fresh: true,
      images: [join(root, "test.png")],
      validate: (value) => assert.equal(value.ok, true),
    });
  await assert.rejects(run, /executable was not found/);
  const calls = join(root, "calls");
  const setOutput = (body: string) => {
    rmSync(join(brain, "state/provider-circuits.json"), { force: true });
    writeFileSync(
      binary,
      `#!${process.execPath}\nconst fs=require('fs'),args=process.argv;fs.readFileSync(0); fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');${body}`,
      { mode: 0o700 },
    );
  };
  for (const [body, category] of [
    ["console.error('login required');process.exit(1)", "agent-auth"],
    ["console.error('image not supported');process.exit(1)", "vision-unavailable"],
    ["setTimeout(()=>{},30000)", "agent-timeout"],
    ["fs.writeFileSync(args[args.indexOf('--output-last-message')+1], 'invalid')", "invalid-output"],
  ] as const) {
    setOutput(body);
    await assert.rejects(() => run(category === "agent-timeout" ? timeoutRunner : runner), (err: unknown) => {
      assert.ok(err instanceof AgentInvocationFailure);
      assert.equal(err.attempts.length, 1);
      assert.equal(err.attempts[0]!.category, category);
      assert.ok(Date.parse(err.retryAt!) > Date.now());
      return true;
    });
  }
  const logs = join(brain, "logs");
  const attempts = readdirSync(logs).filter(name => name.includes("-vision-") && name.endsWith(".json"))
    .map(name => JSON.parse(readFileSync(join(logs, name), "utf8")));
  const timeout = attempts.find(row => row.validation_error_category === "agent-timeout");
  assert.equal(timeout.process_status, "failed");
  assert.ok(timeout.input_chars > 0);
  assert.equal(timeout.input_chars, attempts.find(row => row.validation_error_category === "agent-auth").input_chars);
  assert.ok(attempts.every(row => row.process_status !== "not-started" || !row.input_chars));
  const store = new Store(config, { readOnly: false });
  store.initialize();
  for (let i = 0; i < 3; i++)
    store.importSpooledEvent({
      id: "evt-pin-" + i,
      event_type: "UserPromptSubmit",
      cwd: root,
      session_id: "fixture",
      payload: { prompt: "Test " + i },
      priority: 1,
      created_at: "2020-01-01T00:00:00Z",
    });
  setOutput("console.error('401 Unauthorized');process.exit(1)");
  await assert.rejects(new Pipeline(config, store).processItems("events", store.claimEvents(3)), AgentInvocationFailure);
  const db = store.connect();
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE status='queued' AND attempts=0").get()?.n, 3);
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM queue_failures WHERE item_count=3 AND json_array_length(provider_summary_json)=1",
        )
        .get()?.n,
      1,
    );
  } finally {
    db.close();
  }
  assert.equal(store.claimEvents(3).length, 0);
  setOutput(`fs.writeFileSync(args[args.indexOf('--output-last-message')+1], '{"ok":true,"message":"ready"}')`);
  assert.equal((await run()).ok, true);
  assert.equal(existsSync(marker), false);
  const invocations = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(invocations.length, 6);
  assert.ok(invocations.every((args) => !args.includes("--model")));
  assert.deepEqual(
    providerFailureBreakdown("codex/a: Agent exited 1 | claude/b: timed out").map((x) => [x.provider, x.category]),
    [
      ["claude", "agent-timeout"],
      ["codex", "process-failed"],
    ],
  );
  assert.throws(() => providers({ ...config, agent: { provider: "typo" } }), /policy/);
});

const disconnected = "stream disconnected before completion: llm response empty stream";

test("transport errors are distinguished from authentication and untrusted validation text", () => {
  for (const [message, expected] of [
    [disconnected, "provider-transient"], ["LLM response empty stream code=3003", "provider-transient"],
    ["stream disconnected before completion: connection reset", "provider-transient"],
    ["stream disconnected before completion: timed out", "agent-timeout"],
    ["Agent exited: output limit exceeded (max_tokens)", "output-limit"],
    ["Agent output is not valid JSON: output limit exceeded", "invalid-output"],
    ["Error: Repository identity lookup timed out. Retry when Git is responsive.", "repository-timeout"],
    ["provider unauthorized (401)", "agent-auth"], ["401 Unauthorized", "agent-auth"],
    ["message 401 was empty", "other"], ["unauthorized (403)", "other"],
    ["empty stream", "other"], ["event code=3003", "other"],
    ["Agent output is not valid JSON: " + disconnected, "invalid-output"],
  ] as const) {
    assert.equal(providerFailureCategory(message), expected, message);
    if (expected !== "other") assert.equal(queueFailureCategory(message).key, expected, message);
  }
  const validation = new ValidationError([disconnected + " unauthorized (401)"]);
  assert.equal(providerFailureCategory(validation), "invalid-output");
  const result = workerReceipt({ events: [{ failed: true, error: validation }, { failed: true, error: disconnected }] });
  assert.ok("ingestion" in result);
  assert.deepEqual(result.ingestion.events.errors, { "invalid-output": 1, "provider-transient": 1 });
  assert.equal(JSON.stringify(result).includes(disconnected), false);
  const wrapped = "AgentInvocationFailure: all configured Agent providers failed for role reviewer: traex/default: " + disconnected;
  assert.equal(queueFailureCategory(wrapped + " decision quarantine").kind, "transient");
  assert.equal(providerFailureBreakdown(wrapped)[0]?.category, "provider-transient");
});

test("retry hints are distinct from normal scheduling, update handover and budget deferrals", () => {
  const hint = "AgentInvocationFailure: all configured Agent providers failed for role doctor: traex/default: " + disconnected;
  assert.equal(queueSchedule("queued", 0, hint), "provider");
  assert.equal(queueSchedule("queued", 0, "quoted " + hint), undefined);
  assert.equal(queueSchedule("queued", 0, null), undefined);
  assert.equal(queueSchedule("queued", 0, "manual retry"), undefined);
  assert.equal(queueSchedule("queued", 1, "preempted by higher-priority Business Wiki update"), undefined);
  assert.equal(queueSchedule("queued", 1, "recovered orphaned processing item"), undefined);
  assert.equal(queueSchedule("queued", 1, "Background work deferred by deadline budget"), "budget");
  assert.equal(queueSchedule("queued", 0, "Background work deferred by requests budget"), "budget");
  assert.equal(queueSchedule("queued", 1, "Agent timed out"), "quick");
  assert.equal(queueSchedule("quarantined", 5, hint), "review");
  for (const state of ["processing", "done", "deleted"]) assert.equal(queueSchedule(state, 1, hint), undefined);
});

test("a broken TraeX stream survives a new runner without spending attempts or making a second call", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-stream-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brain = String(initializeWorkspace(root, { rootsMode: "none", agentProvider: "traex" }).brain_home);
  const binary = join(root, "traced"), calls = join(root, "requests");
  const mock = (body: string) => writeFileSync(binary, `#!${process.execPath}
const fs = require('fs'); fs.readFileSync(0); fs.appendFileSync(${JSON.stringify(calls)}, "1");
${body}`, { mode: 0o700 });
  mock(`console.log(JSON.stringify({type:"turn.failed",error:{message:${JSON.stringify(disconnected)}}}));process.exit(1);`);
  const config = loadConfig(brain);
  config.traex = { executable: binary };
  config.codex = config.claude = { executable: binary };
  config.worker = { agent_timeout_seconds: 20, max_attempts: 1, provider_transient_cooldown_seconds: 300 };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  await addText(config, store, "A local source for a stream failure.", "Stream check", "chat-record");
  const started = Date.now();
  await assert.rejects(new Pipeline(config, store).processItems("sources", store.claimSources(1)), (error) => {
    assert.ok(error instanceof AgentInvocationFailure);
    assert.equal(error.attempts.length, 1);
    assert.equal(error.attempts[0]?.category, "provider-transient");
    assert.ok(Date.parse(error.retryAt!) >= started + 300_000);
    return true;
  });
  const retry = (providerCircuitStatus(config).traex as { retry_at: string }).retry_at;
  const fresh = new Store(config, { readOnly: false });
  fresh.importSpooledEvent({ id: "evt-stream", event_type: "UserPromptSubmit", cwd: root, session_id: "stream",
    payload: { prompt: "Another pending item" }, priority: 1, created_at: "2020-01-01T00:00:00Z" });
  await assert.rejects(new Pipeline(config, fresh).processItems("events", fresh.claimEvents(1)), AgentProvidersCoolingDown);
  const reader = new Store(config, { readOnly: true });
  assert.deepEqual(reader.retryScheduleSummary(), { quick_retry: 2, provider_wait: 2, budget_wait: 0, quarantined: 0, next_retry_at: retry });
  assert.equal(reader.queueFailureSummary().actual_failed_batches, 1);
  assert.equal(reader.queueFailureSummary().affected_records, 1);
  assert.equal(fresh.claimEvents(1).length + fresh.claimSources(1).length, 0);
  assert.equal(readFileSync(calls, "utf8"), "1");
  const db = reader.connect();
  try {
    for (const table of ["sources", "events"])
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE attempts=0 AND status='queued' AND available_at=?`).get(retry)?.n, 1);
  } finally { db.close(); }
  const clock = t.mock.method(Date, "now", () => Date.parse(retry));
  assert.equal(fresh.claimSources(1).length, 1);
  assert.equal(fresh.claimEvents(1).length, 1);
  clock.mock.restore();
  // A validator may throw a plain Error quoting hostile text. It must not
  // turn a schema rejection into a login failure or suppress other tasks.
  rmSync(join(brain, "state", "provider-circuits.json"));
  mock(`fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message")+1], '{"ok":true}');`);
  const check = new AgentRunner(config);
  await assert.rejects(check.run("doctor", "test", "probe.schema.json", {
    fresh: true, validate: () => { throw new Error(disconnected + " | codex/default: unauthorized (401)"); },
  }), (error) => {
    assert.ok(error instanceof AgentInvocationFailure);
    assert.equal(error.attempts[0]?.category, "invalid-output");
    assert.deepEqual(providerFailureBreakdown(error.message).map(a => [a.provider, a.category]), [["traex", "invalid-output"]]);
    const receipt = workerReceipt({ sources: [{ failed: true, error: String(error) }] });
    assert.ok("ingestion" in receipt);
    assert.deepEqual(receipt.ingestion.sources.errors, { "invalid-output": 1 });
    return true;
  });
  const circuit = providerCircuitStatus(config).traex as { status: string; category: string };
  assert.equal(circuit.status, "available");
  assert.equal(circuit.category, "invalid-output");
});
