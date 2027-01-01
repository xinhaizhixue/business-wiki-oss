import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { reserveAgentCall } from "../src/agent-budget.js";
import { AgentInvocationFailure, type AgentRunner } from "../src/agent.js";
import { indexRecovery } from "../src/applicability-schedule.js";
import { eventTriageContract } from "../src/event-triage.js";
import { addText } from "../src/ingest.js";
import { deferPage } from "../src/maintenance-progress.js";
import { Pipeline } from "../src/pipeline.js";
import { Publisher } from "../src/publisher.js";
import { deferredRetry, proposalRetry, queueSchedule, retryAlone } from "../src/retry-policy.js";
import { UpdatePreempted } from "../src/update-intent.js";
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

test("only the winning overdue isolated event can use the first round's reserve before audits", async t => {
  const { root, config, store, old, worker, pipeline, consume, order, ids, page } = await setup(t);
  store.finishItems("sources", [old]);
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  for (const id of ["older", "due-first", "cooling"]) {
    store.importSpooledEvent({ id, event_type: "UserPromptSubmit", cwd: root, payload: { prompt: id },
      priority: 2, created_at: ago(id === "older" ? 180 : 120) });
  }
  const db = store.connect();
  try {
    const fail = db.prepare("UPDATE events SET attempts=1,error=?,available_at=? WHERE id=?");
    fail.run(retryAlone, ago(25), "older");
    fail.run(retryAlone, ago(40), "due-first");
    fail.run(retryAlone, ago(-10), "cooling");
  } finally { db.close(); }
  pipeline.processItems = async (table, rows) => {
    const result = await consume(table, rows);
    assert.ok(reserveAgentCall(3600) <= 1200);
    new Publisher(config, store).publish(proposal([page("from-event")]), "fixture");
    return { ...result, published: true };
  };
  const result = await worker.runOnce({ force: true });
  assert.deepEqual(order, ["structure", "events", "structure", "semantic", "deep"]);
  assert.deepEqual(ids, ["due-first"]);
  assert.equal(store.queueCounts()["events.queued"], 2);
  assert.deepEqual(schedule(result), { rounds: 1, round_limit: 1, early_sources: 0, early_events: 1, early_deferred: false });
  assert.equal((result.agent_budget as { calls: number }).calls, 3);
  assert.equal(store.claimEventIds(["cooling"]).length, 0);
});

test("a reserved event respects ready sources, priority and the exact triage decision", async t => {
  const { root, store, old } = await setup(t);
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  for (const id of ["retry", "urgent"]) store.importSpooledEvent({ id, event_type: "UserPromptSubmit", cwd: root,
    payload: { prompt: id }, priority: id === "urgent" ? 10 : 1, created_at: ago(90) });
  const db = store.connect();
  try {
    db.prepare("UPDATE events SET attempts=1,error=?,available_at=? WHERE id='retry'").run(retryAlone, ago(25));
    const cutoff = ago(20);
    assert.deepEqual(store.claimOverdueEvent(cutoff, null), []);
    store.finishItems("events", ["urgent"]);
    assert.deepEqual(store.claimOverdueEvent(cutoff, null), []);
    store.finishItems("sources", [old]);
    assert.deepEqual(store.claimOverdueEvent(ago(30), null), []);
    const { protocol } = eventTriageContract(store);
    const claim = () => store.claimOverdueEvent(cutoff, protocol);
    assert.deepEqual(claim(), []);
    db.prepare(`INSERT INTO event_triage_decisions(event_id,payload_sha256,protocol_sha256,disposition,run_id,reviewed_at)
      SELECT id,business_wiki_sha256(payload_json),'old','compile','fixture',? FROM events WHERE id='retry'`).run(ago(50));
    assert.deepEqual(claim(), []);
    db.prepare("UPDATE event_triage_decisions SET protocol_sha256=?,payload_sha256='old'").run(protocol);
    assert.deepEqual(claim(), []);
    db.exec("UPDATE event_triage_decisions SET payload_sha256=(SELECT business_wiki_sha256(payload_json) FROM events WHERE id='retry')");
    const [winner] = claim();
    assert.equal(winner?.id, "retry");
    assert.equal(winner?.attempts, 1);
  } finally { db.close(); }
});

test("a deferred isolated event keeps its ruling stage and can use a full ordinary run", async t => {
  const { root, config, store, old, worker, order } = await setup(t);
  store.finishItems("sources", [old]);
  const when = "2020-01-01T00:00:00.000Z";
  const marker = retryAlone + "Redraft for review. all configured Agent providers failed for role adjudicator: fixture";
  store.importSpooledEvent({ id: "oversize", event_type: "UserPromptSubmit", cwd: root, payload: { prompt: "review" },
    priority: 2, created_at: when });
  const db = store.connect();
  try {
    db.prepare("UPDATE events SET attempts=2,error=?,available_at=? WHERE id='oversize'").run(marker, when);
    const runner = { async run() {
      order.push("compile");
      for (let i = 0; i < 9; i++) reserveAgentCall(10);
      throw new Error("the ninth call should not run");
    } } as unknown as AgentRunner;
    const attempt = new Worker(config, store, new Pipeline(config, store, runner));
    attempt.doctor.structural = worker.doctor.structural;
    attempt.doctor.semantic = worker.doctor.semantic;
    const result = await attempt.runOnce({ force: true });
    assert.deepEqual(order, ["structure", "compile", "semantic", "deep"]);
    assert.equal((result.agent_budget as { calls: number }).calls, 10);
    assert.equal(schedule(result)?.early_deferred, true);
    const row = db.prepare("SELECT attempts,status,error FROM events WHERE id='oversize'").get()!;
    assert.equal(row.attempts, 2);
    assert.equal(queueSchedule(String(row.status), 2, row.error), "budget");
    assert.equal(proposalRetry(row.error), "redraft");
    const cooled = deferredRetry(row.error, "cooling", "cooldown");
    assert.equal(queueSchedule("queued", 2, cooled), "cooldown");
    assert.equal(proposalRetry(cooled), "redraft");
    assert.equal(deferredRetry(cooled, "deferred", "budget"), row.error);
    db.prepare("UPDATE events SET available_at=? WHERE id='oversize'").run(when);
  } finally { db.close(); }
  order.length = 0;
  await worker.runOnce({ force: true });
  assert.deepEqual(order, ["structure", "semantic", "deep", "events"]);
  assert.equal(store.readyWorkCount(), 0);
});

test("one long overdue single retry can regain its place without taking the next round or overriding priority", async t => {
  const { config, root, worker, store, ids, old, add } = await setup(t);
  config.worker = { ...(config.worker as Record<string, unknown>), max_ingestion_rounds_per_run: 2, max_events_per_compile: 1 };
  const sources = [await add("first"), await add("second")];
  const events = ["cooling", "recent", "late", "later", "waiting", "also-waiting", "urgent"];
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  for (const id of events) store.importSpooledEvent({ id, event_type: "UserPromptSubmit", cwd: root,
    payload: { prompt: id }, priority: id === "urgent" ? 10 : 1, created_at: ago(120 - events.indexOf(id)) });
  const db = store.connect();
  try {
    db.prepare("UPDATE sources SET created_at=? WHERE id=?").run(ago(116), old);
    for (const table of ["sources", "events"]) {
      const retry = db.prepare(`UPDATE ${table} SET attempts=1, error=?, created_at=?, available_at=? WHERE id=?`);
      const rows = table === "sources" ? sources : events.slice(0, 4);
      rows.forEach((id, i) => retry.run(retryAlone, ago(120 - i), ago(id === "cooling" ? -30 : id === "recent" ? 1 : 60), id));
    }
  } finally { db.close(); }
  await worker.runOnce({ force: true, runHealth: false });
  assert.deepEqual(ids.splice(0), [sources[0], "urgent", old, "waiting"]);
  await worker.runOnce({ force: true, runHealth: false });
  assert.deepEqual(ids, [sources[1], "late", "also-waiting"]);
  assert.equal(store.claimEventIds(["cooling"]).length, 0);
});

test("an isolated retry cannot keep taking the first slot from a longer overdue peer", async t => {
  const { root, store, old, add } = await setup(t);
  const sources = [await add("just retried"), await add("waiting longer"), await add("preferred")];
  const events = ["just-retried", "waiting-longer", "lower-priority"];
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  for (const id of events) store.importSpooledEvent({ id, event_type: "UserPromptSubmit", cwd: root,
    payload: { prompt: id }, priority: id === "lower-priority" ? 1 : 2, created_at: ago(200) });
  const db = store.connect();
  try {
    db.prepare("UPDATE sources SET created_at=? WHERE id=?").run(ago(300), old);
    for (const table of ["events", "sources"]) {
      const failed = db.prepare(`UPDATE ${table} SET attempts=1,error=?,created_at=?,available_at=? WHERE id=?`);
      const ids = table === "events" ? events : sources;
      ids.forEach((id, i) => failed.run(retryAlone, ago(200 - i), ago(25 + 60 * i), id));
    }
  } finally { db.close(); }
  const rejoinBefore = ago(20);
  assert.equal(store.claimSources(1, { rejoinBefore })[0]!.id, old);
  assert.equal(store.claimSources(1, { rejoinBefore, preferredIds: [sources[0]!] })[0]!.id, sources[0]);
  assert.equal(store.claimSources(1, { rejoinBefore, availableBy: ago(60) })[0]!.id, sources[2]);
  assert.deepEqual(store.claimEvents(4, rejoinBefore).map(row => row.id), ["waiting-longer"]);
  assert.equal(store.claimEvents(1, rejoinBefore)[0]!.id, "just-retried");
});

test("a deep check due during ingestion gets the next turn after a complete source and event round", async t => {
  const { config, store, worker, pipeline, order, consume, root, ids } = await setup(t);
  config.worker = { ...(config.worker as Record<string, unknown>), max_ingestion_rounds_per_run: 4, max_events_per_compile: 2 };
  config.health = { ...(config.health as Record<string, unknown>), batch_interval_hours: 1 };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const generation = store.getState("current_generation");
  for (const kind of ["structural", "semantic"]) store.recordHealth(kind, "healthy", {}, generation, new Date().toISOString());
  store.recordHealth("deep", "partial", { backlog: { pending: 1 }, coverage: { audited_pages: 1 } }, generation, new Date().toISOString());
  const db = store.connect();
  try {
    const ended = new Date(now - 44 * 60_000).toISOString();
    db.prepare("UPDATE health_runs SET started_at=?, finished_at=? WHERE kind='deep'").run(ended, ended);
  } finally { db.close(); }
  for (let i = 0; i < 4; i++) store.importSpooledEvent({ id: "evt-boundary-" + i, event_type: "UserPromptSubmit",
    cwd: root, payload: { prompt: "Progress " + i }, priority: 10, created_at: "2020-01-01T00:00:00Z" });
  pipeline.processItems = async (table, rows) => {
    now += (table === "sources" ? 17 : 12) * 60_000;
    return consume(table, rows);
  };
  const first = await worker.runOnce();
  assert.deepEqual(order, ["sources", "events"]);
  assert.equal(schedule(first).rounds, 1);
  assert.equal(first.stop_reason, "maintenance-due");
  const receipt = workerReceipt(first);
  assert.ok("stop_reason" in receipt && receipt.stop_reason === "maintenance-due");
  assert.equal(first.timed_out, false);
  assert.equal(first.pending, 2);
  const pending = store.connect();
  try {
    assert.equal((pending.prepare("SELECT count(*) n FROM events WHERE status='queued' AND attempts=0").get() as { n: number }).n, 2);
  } finally { pending.close(); }
  order.length = 0;
  pipeline.processItems = consume;
  await worker.runOnce();
  assert.deepEqual(order, ["structure", "deep", "events"]);
  assert.equal(new Set(ids).size, 5);
  assert.equal(store.readyWorkCount(), 0);
});

test("a failed audit waits for backoff, then gets a turn before another ingestion round", async t => {
  const { root, config, store, pipeline, consume, order, page } = await setup(t);
  config.worker = { ...(config.worker as Record<string, unknown>), max_ingestion_rounds_per_run: 3, max_events_per_compile: 1 };
  config.health = { deep_batch_pages: 3 };
  new Publisher(config, store).publish(proposal(["one", "two", "three"].map(page)), "fixture");
  const worker = new Worker(config, store, pipeline);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  store.recordHealth("semantic", "healthy", {}, store.getState("current_generation"), new Date(now).toISOString());
  for (let i = 0; i < 3; i++) store.importSpooledEvent({ id: "evt-retry-" + i, event_type: "UserPromptSubmit",
    cwd: root, payload: { prompt: "Work " + i }, priority: 10, created_at: "2020-01-01T00:00:00Z" });
  let calls = 0;
  pipeline.runner.run = async role => {
    order.push(role);
    if (++calls === 1) throw new AgentInvocationFailure(role, ["output limit exceeded"],
      [{ provider: "traex", model: "default", category: "output-limit", occurrences: 1 }]);
    return { decision: "noop", risk: "low", reason: "No changes", pages: [], issues: [] };
  };
  pipeline.processItems = async (table, rows) => {
    if (table === "events") now += 160_000;
    return consume(table, rows);
  };
  const result = await worker.runOnce();
  assert.equal(store.getState("health_batch_limit_deep"), "1");
  assert.equal(schedule(result).rounds, 2);
  assert.equal(result.stop_reason, "maintenance-due");
  assert.equal(result.pending, 1);
  await worker.runOnce();
  assert.deepEqual(order, ["doctor", "sources", "events", "events", "doctor", "events"]);
  assert.equal(store.latestHealth("deep")!.status, "healthy");
  assert.equal(store.readyWorkCount(), 0);
});

test("an update interrupting a scope scan leaves the same page due on the next run", async t => {
  const { config, store, worker, pipeline, page } = await setup(t);
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 1 };
  new Publisher(config, store).publish(proposal([page("legacy")]), "fixture");
  const requests: string[] = [];
  pipeline.runner.run = async (role, input) => {
    requests.push(role);
    assert.match(input, /legacy/);
    throw new UpdatePreempted({ format: 1, pid: process.pid, nonce: "fixture", created_at: new Date().toISOString() });
  };
  for (let i = 0; i < 2; i++) {
    assert.equal((await worker.runOnce()).reason, "update-preempted");
    assert.equal(store.getState("context-index.last-run"), null);
    assert.equal(store.getState("context-index.priority-turn"), null);
  }
  assert.deepEqual(requests, ["extractor", "extractor"]);
});

test("a busy worker that skips group recovery yields to a newly due scope scan after cooldown", async t => {
  const { config, store, worker, pipeline, order, consume, root, page } = await setup(t);
  config.worker = { ...(config.worker as Record<string, unknown>), max_ingestion_rounds_per_run: 3, max_events_per_compile: 1 };
  config.agent = { provider: "traex" };
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 1, applicability_backfill_interval_hours: 1 };
  new Publisher(config, store).publish(proposal([page("legacy")]), "fixture");
  deferPage(store, "applicability", store.wikiPage("legacy")!, "needs-evidence", {}, 120, true);
  let now = Date.now() + 2 * 3_600_000;
  for (const kind of ["structural", "semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date(now).toISOString());
  t.mock.method(Date, "now", () => now);
  const previous = new Date(now - 30 * 60_000).toISOString();
  store.setState("context-index.last-run", previous);
  assert.deepEqual(indexRecovery(store, Date.parse(previous), 3_600_000), { slug: "legacy", split: true });
  for (let i = 0; i < 3; i++) store.importSpooledEvent({ id: "evt-scan-" + i, event_type: "Stop",
    cwd: root, payload: { prompt: "Progress " + i }, priority: 10, created_at: "2020-01-01T00:00:00Z" });
  pipeline.processItems = async (table, rows) => {
    if (table === "events" && !order.includes("events")) {
      now += 31 * 60_000;
      writeFileSync(join(config._brain_home, "state", "provider-circuits.json"),
        JSON.stringify({ traex: { category: "agent-auth", retry_at: new Date(now + 900_000).toISOString() } }));
    } else if (table === "events") now += 16 * 60_000;
    return consume(table, rows);
  };
  const result = await worker.runOnce();
  assert.deepEqual(order, ["sources", "events", "events"]);
  assert.equal(result.stop_reason, "maintenance-due");
  assert.equal(result.pending, 1);
  assert.equal(result.context_index, undefined);
  assert.equal(store.getState("context-index.last-recovery"), null);
  assert.equal(store.getState("context-index.last-run"), previous);
  assert.equal((result.agent_budget as { calls: number }).calls, 0);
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
