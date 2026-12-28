import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { reserveAgentCall } from "../src/agent-budget.js";
import type { AgentRunner } from "../src/agent.js";
import { addText } from "../src/ingest.js";
import { Pipeline } from "../src/pipeline.js";
import { Publisher } from "../src/publisher.js";
import { sha256, stableJson } from "../src/util.js";
import { Worker } from "../src/worker.js";
import { workerReceipt } from "../src/worker-receipt.js";
import { maintenanceFixture, proposal } from "./maintenance-fixture.js";

function schedule(result: Record<string, unknown>) {
  const receipt = workerReceipt(result);
  assert.ok("ingestion_scheduling" in receipt);
  return receipt.ingestion_scheduling;
}

async function setup(t: TestContext) {
  const { root, config, store, page, dispose } = await maintenanceFixture();
  t.after(dispose);
  config.worker = { ...(config.worker as Record<string, unknown>), max_ingestion_rounds_per_run: 1, max_sources_per_run: 4 };
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 0 };
  const order: string[] = [];
  const ids: string[] = [];
  const pipeline = new Pipeline(config, store);
  const worker = new Worker(config, store, pipeline);
  const consume: Pipeline["processItems"] = async (table, rows) => {
    order.push(table);
    ids.push(...rows.map(row => row.id));
    store.finishItems(table, rows.map(row => row.id));
    return { processed: rows.length, published: false };
  };
  pipeline.processItems = consume;
  worker.doctor.structural = () => {
    order.push("structure");
    return { status: "healthy", generation_id: store.getState("current_generation") };
  };
  worker.doctor.semantic = async (deep, structural) => {
    assert.equal(structural?.generation_id, store.getState("current_generation"));
    order.push(deep ? "deep" : "semantic");
    reserveAgentCall(12);
    return { status: "healthy" };
  };
  const age = (id: string, when = "2020-01-01T00:00:00+00:00") => {
    const db = store.connect();
    try { db.prepare("UPDATE sources SET available_at=? WHERE id=?").run(when, id); }
    finally { db.close(); }
  };
  const add = async (key: string) => (await addText(config, store, "Review " + key, key, "reference")).source_id;
  const old = await add("waiting");
  age(old);
  return { root, config, store, worker, pipeline, consume, order, ids, page, add, age, old };
}

test("waiting sources spend one reserved slot, then both due audits see the new generation", async t => {
  const { config, store, worker, pipeline, consume, order, ids, page, add, age, old } = await setup(t);
  const fresh = await add("fresh");
  const retry = await add("future");
  age(retry, "2099-02-01T00:00:00+00:00");
  const second = await add("another old source");
  age(second);
  const third = await add("third waiting source");
  age(third);
  pipeline.processItems = async (table, rows) => {
    const result = await consume(table, rows);
    assert.ok(reserveAgentCall(3600) <= 1200);
    new Publisher(config, store).publish(proposal([page("current")]), "fixture");
    return { ...result, published: true };
  };
  const result = await worker.runOnce({ force: true });
  assert.deepEqual(order, ["structure", "sources", "structure", "semantic", "deep"]);
  assert.equal(ids.length, 2);
  assert.ok(ids.every(id => [old, second, third].includes(id)));
  assert.equal(store.queueCounts()["sources.queued"], 3);
  assert.deepEqual(schedule(result), { rounds: 1, round_limit: 1, early_sources: 2, early_deferred: false });
  assert.equal((result.agent_budget as { calls: number }).calls, 3);
  assert.deepEqual(store.claimSourceIds([retry]), []);
  assert.equal(store.claimSourceIds([fresh]).length, 1);
});

test("a hook arriving during an audit uses the same run and ingestion limit exactly once", async t => {
  const { config, worker, store, ids, old, order } = await setup(t);
  store.finishItems("sources", [old]);
  // The real hook records the resolved workspace, even under a symlinked TMPDIR.
  const material = { event_type: "UserPromptSubmit", session_id: "fixture", cwd: config._workspace_root, payload: { prompt: "late event" } };
  const id = "evt-" + sha256(stableJson(material)).slice(0, 24);
  const audit = worker.doctor.semantic.bind(worker.doctor);
  worker.doctor.semantic = async (deep, structural) => {
    if (deep) writeFileSync(join(config._brain_home, "state", "event-spool", id + ".json"),
      stableJson({ ...material, id, priority: 1, created_at: new Date().toISOString() }), { mode: 0o600 });
    return audit(deep, structural);
  };
  const result = await worker.runOnce({ force: true });
  assert.deepEqual((result.event_spool as { errors: unknown[] }).errors, []);
  assert.deepEqual(order, ["structure", "semantic", "deep", "events"]);
  assert.deepEqual(ids, [id]);
  assert.equal((result.event_spool as { inserted: number }).inserted, 1);
  assert.equal(schedule(result).rounds, 1);
  assert.equal(store.readyWorkCount(), 0);
});

test("an eligible event batch or a smaller reserve keeps normal ordering", async t => {
  const { config, root, store, worker, order, age, add } = await setup(t);
  store.importSpooledEvent({ id: "evt-wait", event_type: "UserPromptSubmit", cwd: root, payload: { prompt: "waiting event" },
    priority: 10, created_at: "2020-01-01T00:00:00Z" });
  await worker.runOnce({ force: true });
  assert.deepEqual(order, ["structure", "semantic", "deep", "sources", "events"]);
  order.length = 0;
  age(await add("small reserve"));
  config.worker = { ...(config.worker as Record<string, unknown>), max_run_seconds: 900, max_agent_calls_per_run: 12 };
  await worker.runOnce({ force: true });
  assert.deepEqual(order, ["structure", "semantic", "deep", "sources"]);
});

test("a deferred reserved turn refunds attempts and the next eligible batch can use the ordinary budget", async t => {
  const { config, store, order, age, old, worker } = await setup(t);
  const runner = { async run() {
    order.push("compile");
    for (let i = 0; i < 9; i++) reserveAgentCall(10);
    throw new Error("the ninth call should not run");
  } } as unknown as AgentRunner;
  const attempt = new Worker(config, store, new Pipeline(config, store, runner));
  attempt.doctor.structural = worker.doctor.structural;
  attempt.doctor.semantic = worker.doctor.semantic;
  const first = await attempt.runOnce({ force: true });
  assert.deepEqual(order, ["structure", "compile", "semantic", "deep"]);
  assert.equal((first.agent_budget as { calls: number }).calls, 10);
  assert.equal(schedule(first)?.early_deferred, true);
  assert.deepEqual(store.claimSourceIds([old]), []);
  const db = store.connect();
  try {
    const row = db.prepare("SELECT attempts,status FROM sources WHERE id=?").get(old)!;
    assert.equal(row.status, "queued");
    assert.equal(row.attempts, 0);
  } finally { db.close(); }
  age(old);
  order.length = 0;
  const second = await worker.runOnce({ force: true });
  assert.deepEqual(order, ["structure", "semantic", "deep", "sources"]);
  assert.equal(schedule(second)?.early_sources, 0);
  assert.equal(store.getState("worker.source-after-maintenance"), "0");
  assert.equal(store.queueCounts()["sources.queued"] ?? 0, 0);
});
