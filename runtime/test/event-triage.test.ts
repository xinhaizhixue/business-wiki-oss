import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, afterEach } from "node:test";
import type { AgentRunner } from "../src/agent.js";
import { AgentBudgetExhausted, reserveAgentCall, withAgentBudget } from "../src/agent-budget.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { decodeTriageValue, encodeEventTriage, triageQueuedEvents, type TriageRow } from "../src/event-triage.js";
import { finishEventWindow, prepareEventWindow } from "../src/event-coverage.js";
import { Pipeline } from "../src/pipeline.js";
import { Store } from "../src/store.js";
import { Worker } from "../src/worker.js";
import { workerReceipt } from "../src/worker-receipt.js";

let root: string; let store: Store;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "wiki-event-triage-")); store = new Store(loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home)), { readOnly: false }); store.initialize(); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
function event(id: string, payload: Record<string, unknown>) { store.importSpooledEvent({ id, event_type: "UserPromptSubmit", session_id: "fixture", cwd: root, payload, created_at: "2020-01-01T00:00:00Z", priority: 1 }); }
function fake(accept: boolean, omit = false): AgentRunner {
  return { async run(_role: string, prompt: string, schema: string, options: { validate?: (value: Record<string, unknown>) => void }) {
    const packet = JSON.parse(prompt.split("<event_packet>\n")[1]!.split("\n</event_packet>")[0]!);
    const value = schema === "event-triage.schema.json" ? { decisions: (omit ? packet.groups.slice(1) : packet.groups).map((g: { group_id: string }, i: number) => ({ group_id: g.group_id, decision: i ? "compile" : "no_durable_change", reason: i ? "retain durable candidate" : "transient progress only" })) } :
      { verdict: accept ? "accept" : "revise", reason: "independent review", unsupported_claims: [], conflicts: [], required_actions: [] };
    options.validate?.(value); return value;
  } } as unknown as AgentRunner;
}

test("a provider cooldown defers triage and compilation without reporting a failed batch", async t => {
  const config = store.config;
  config.agent = { provider: "traex" };
  config.traex = { executable: join(root, "unused") };
  store.setState("event-triage.enabled", "1");
  event("evt-wait", { prompt: "Progress" });
  const retry = Math.trunc(Date.now() / 1000) * 1000 + 900_500;
  writeFileSync(join(config._brain_home, "state", "provider-circuits.json"),
    JSON.stringify({ traex: { category: "agent-auth", retry_at: new Date(retry).toISOString() } }));
  const receipt = workerReceipt(await new Worker(config, store).runOnce({ runHealth: false }));
  assert.ok("ingestion" in receipt);
  assert.equal(receipt.agent_budget.calls, 0);
  assert.deepEqual(receipt.failures, {});
  assert.equal(receipt.event_triage?.reason, "provider-cooldown");
  assert.ok("deferred" in receipt.event_triage && receipt.event_triage.deferred === true);
  assert.equal(receipt.ingestion.events.failed, 0);
  assert.equal(receipt.ingestion.events.deferred, 1);
  assert.deepEqual(receipt.ingestion.events.reasons, { "provider-cooldown": 1 });
  assert.equal(store.queueFailureSummary().actual_failed_batches, 0);
  assert.equal(store.queueCounts()["events.queued"], 1);
  assert.equal(store.readyWorkCount(), 0);

  let now = retry - 1;
  t.mock.method(Date, "now", () => now);
  assert.equal(store.readyWorkCount(), 0);
  assert.equal(store.eventBatchStats().count, 0);
  assert.deepEqual(store.claimEvents(1), []);
  now = retry;
  assert.equal(store.readyWorkCount(), 1);
  assert.equal(store.eventBatchStats().count, 1);
  const resumed = new Worker(config, store, new Pipeline(config, store, fake(true)));
  await resumed.runOnce({ runHealth: false });
  assert.equal(store.queueCounts()["events.done"], 1);
});

test("event transport is lossless across Unicode, repeated boilerplate and reserved-looking user objects", () => {
  const payload = { prompt: ("保留换行与 Unicode 😀 é\r\n".repeat(200)), nested: { type: "shared_text", fragments: ["T900"] }, array: [null, 5, true], turn_id: "one" };
  const rows: TriageRow[] = Array.from({ length: 20 }, (_, i) => ({ id: `evt-${i}`, event_type: "UserPromptSubmit", session_id: "fixture", cwd: root,
    payload_json: JSON.stringify({ ...payload, turn_id: String(i) }), priority: 1, created_at: "2020-01-01Z" }));
  const packet = encodeEventTriage(rows); const dict = packet.text_dictionary as Record<string, string>;
  const groups = packet.groups as Array<{ common_payload: unknown; occurrences: unknown }>;
  assert.equal(groups.length, 1);
  const common = decodeTriageValue(groups[0]!.common_payload, dict) as Record<string, unknown>;
  const occurrences = decodeTriageValue(groups[0]!.occurrences, dict) as Array<{ id: string; varying_fields: Record<string, unknown> }>;
  for (const item of occurrences) assert.deepEqual({ ...common, ...item.varying_fields }, JSON.parse(rows.find(row => row.id === item.id)!.payload_json));
  assert.ok(JSON.stringify(packet).length < rows.reduce((sum, row) => sum + row.payload_json.length, 0) / 3);
});

test("only independently accepted full-input noops complete; raw events and compile candidates remain intact", async () => {
  event("evt-a", { prompt: "Transient progress", turn_id: "a" }); event("evt-b", { prompt: "Transient progress", turn_id: "b" });
  event("evt-c", { prompt: "Remember the required release prerequisite", turn_id: "c" });
  const before = store.evidenceRecords(["evt-a", "evt-b", "evt-c"]).map(row => row.text);
  const result = await triageQueuedEvents(store, { run: true, apply: true, runner: fake(true) });
  assert.equal(result.noop_applied, 2); assert.equal(result.compile_required, 1);
  assert.equal(store.queueCounts()["events.queued"], 1);
  assert.deepEqual(store.evidenceRecords(["evt-a", "evt-b", "evt-c"]).map(row => row.text), before);
  const next = await triageQueuedEvents(store); assert.equal(next.reviewed, 0);
  const db = store.connect(); try { db.prepare("UPDATE events SET payload_json=? WHERE id='evt-c'").run(JSON.stringify({ prompt: "new payload" })); } finally { db.close(); }
  assert.equal(((await triageQueuedEvents(store)).plan as { packet_events: number }).packet_events, 1);
});

const approval = { verdict: "accept", reason: "Transient progress only", unsupported_claims: [], conflicts: [], required_actions: [] };

test("independent group reviews spare only approved omissions in one mixed event packet", async () => {
  const ids = Array.from({ length: 21 }, (_, i) => "evt-" + String(i + 1).padStart(2, "0"));
  ids.forEach((id, i) => event(id, { prompt: "Update " + i, ...(i === 20 && { _truncated: true }) }));
  const before = store.evidenceRecords(ids).map(row => row.text);
  const calls: string[] = [];
  const runner = fake(true);
  runner.run = async (role, prompt, schema, options) => {
    calls.push(role);
    assert.match(prompt, /evt-21/);
    const value = role === "extractor"
      ? { decisions: ids.map((_, i) => ({ group_id: "G" + (i + 1), decision: i < 19 ? "no_durable_change" : "compile", reason: "Classified" })) }
      : { reviews: ids.slice(0, 19).map((_, i) => ({ ...approval, slug: "G" + (i + 1),
        ...(i === 2 && { verdict: "revise", reason: "Missing correction" }),
        ...(i === 16 && { required_actions: ["Check the exception"] }) })).reverse() };
    if (role === "skeptic") {
      assert.equal(schema, "scope-review.schema.json");
      assert.match(prompt, /"G18","G19"\]/);
    }
    options?.validate?.(value);
    return value;
  };
  const result = await triageQueuedEvents(store, { run: true, apply: true, runner });
  assert.deepEqual(calls, ["extractor", "skeptic"]);
  assert.equal(result.noop_applied, 17);
  assert.deepEqual(result.compile_ids, ["evt-03", "evt-17", "evt-20", "evt-21"]);
  assert.equal(store.queueCounts()["events.queued"], 4);
  assert.deepEqual(store.evidenceRecords(ids).map(row => row.text), before);
  const db = store.connect();
  try {
    const { review_json } = db.prepare("SELECT review_json FROM event_triage_runs").get() as { review_json: string };
    const audit = JSON.parse(review_json);
    assert.equal(audit.reviews.length, 19);
    assert.equal(audit.verdict, "revise");
    assert.match(review_json, /Check the exception/);
  } finally { db.close(); }
  assert.equal((await triageQueuedEvents(store)).reviewed, 0);
});

test("group reviews reject incomplete coverage, retain objections during repair and honor a shared veto", async () => {
  event("evt-a", { prompt: "A" }); event("evt-b", { prompt: "B" });
  const runner = fake(true);
  const a = { slug: "G1", ...approval }, b = { slug: "G2", ...approval };
  const objection = { ...approval, verdict: "revise", reason: "Both events renew a requirement" };
  runner.run = async (role, _prompt, _schema, options) => {
    if (role === "extractor") return { decisions: ["G1", "G2"].map(group_id => ({ group_id, decision: "no_durable_change", reason: "Progress" })) };
    const check = options!.validate!;
    assert.throws(() => check(approval));
    for (const reviews of [[a], [a, a], [a, { ...b, slug: "G3" }], [{ ...a, ...objection }]]) {
      assert.throws(() => check({ reviews }));
    }
    assert.throws(() => check({ reviews: [a, b] }), /previous objection/);
    assert.equal(store.queueCounts()["events.queued"], 2);
    return objection;
  };
  const result = await triageQueuedEvents(store, { run: true, apply: true, runner });
  assert.equal(result.noop_applied, 0);
  assert.equal(store.queueCounts()["events.queued"], 2);
});

test("a packet larger than the review contract keeps a single full-input veto", async () => {
  const decisions = Array.from({ length: 65 }, (_, i) => {
    event("evt-" + i, { prompt: "Check " + i });
    return { group_id: "G" + (i + 1), decision: "no_durable_change", reason: "Transient" };
  });
  const runner = fake(true);
  runner.run = async (role, prompt, schema) => {
    if (role === "extractor") return { decisions };
    assert.equal(schema, "review.schema.json");
    assert.match(prompt, /"G65"/);
    return { ...approval, conflicts: ["Scope unclear"] };
  };
  const result = await triageQueuedEvents(store, { run: true, apply: true, runner });
  assert.equal(result.noop_applied, 0);
  assert.equal(result.compile_required, 65);
});

test("missing group decisions or a skeptical review cannot silently drain the queue", async () => {
  event("evt-a", { prompt: "A durable correction" });
  await assert.rejects(triageQueuedEvents(store, { run: true, apply: true, runner: fake(true, true) }));
  assert.equal(store.queueCounts()["events.queued"], 1);
  const rejected = await triageQueuedEvents(store, { run: true, apply: true, runner: fake(false) });
  assert.equal(rejected.noop_applied, 0); assert.equal(store.queueCounts()["events.queued"], 1);
  const inconsistent = fake(true);
  const run = inconsistent.run.bind(inconsistent);
  inconsistent.run = async (...args) => {
    const result = await run(...args);
    return args[0] === "skeptic" ? { ...result, required_actions: ["Preserve the correction"] } : result;
  };
  const kept = await triageQueuedEvents(store, { run: true, reconsider: true, apply: true, runner: inconsistent });
  assert.equal(kept.noop_applied, 0);
  assert.equal(store.queueCounts()["events.queued"], 1);
});

test("triage never spends the last review call on a classification or drops a compile decision during repair", async () => {
  event("evt-keep", { prompt: "Retain this condition." });
  const runner = fake(true);
  const run = runner.run.bind(runner);
  runner.run = async (...args) => {
    assert.equal(args[0], "extractor");
    const options = args[3]!;
    options.beforeAttempt?.();
    reserveAgentCall(10);
    assert.throws(() => options.validate!({ decisions: [{ group_id: "G1", decision: "compile", reason: "x".repeat(701) }] }));
    options.beforeAttempt?.();
    reserveAgentCall(10);
    return run(...args);
  };
  for (const limit of [1, 2, 3]) {
    await withAgentBudget(Date.now() + 60000, limit, async budget => {
      const attempt = triageQueuedEvents(store, { run: true, apply: true, runner });
      if (limit < 3) await assert.rejects(attempt, AgentBudgetExhausted);
      else await assert.rejects(attempt, /retain earlier compilation candidates/);
      assert.equal(budget.calls, limit - 1);
      assert.equal(store.queueCounts()["events.queued"], 1);
    });
  }
});

test("reconsider explicitly re-reviews retained candidates; ordinary runs reuse their hash-bound decisions", async () => {
  event("evt-retained", { last_assistant_message: "NO_REPLY", transcript_path: null });
  await triageQueuedEvents(store, { run: true, apply: true, runner: fake(false) });
  assert.equal((await triageQueuedEvents(store, { run: true, apply: true, runner: fake(true) })).reviewed, 0);
  assert.equal(store.queueCounts()["events.queued"], 1);
  const before = store.evidenceRecords(["evt-retained"])[0]!.text;
  const result = await triageQueuedEvents(store, { run: true, apply: true, reconsider: true, runner: fake(true) });
  assert.equal(result.reviewed, 1); assert.equal(result.noop_applied, 1);
  assert.equal(store.evidenceRecords(["evt-retained"])[0]!.text, before);
  const db = store.connect();
  try { assert.equal((db.prepare("SELECT count(*) n FROM event_triage_runs").get() as { n: number }).n, 2); }
  finally { db.close(); }
});

test("automatic triage requires explicit owner opt-in and never enables from a plan or ordinary apply", async () => {
  await triageQueuedEvents(store);
  await triageQueuedEvents(store, { run: true, apply: true });
  assert.equal(store.getState("event-triage.enabled"), null);
  await assert.rejects(triageQueuedEvents(store, { enable: true }), /requires a writable owner/);
  assert.equal(store.getState("event-triage.enabled"), null);
  await triageQueuedEvents(store, { run: true, apply: true, enable: true });
  assert.equal(store.getState("event-triage.enabled"), "1");
});

test("a per-group review wrapper cannot silently become a default review or a cached compilation decision", async () => {
  event("evt-review-shape", { last_assistant_message: "NO_REPLY", transcript_path: null });
  const correct = fake(true);
  const invalid = { async run(role: string, prompt: string, schema: string, options: { validate?: (v: Record<string, unknown>) => void }) {
    if (role !== "skeptic") return correct.run(role, prompt, schema, options);
    const value = { reviews: [{ group_id: "G1", accepted: true, review_decision: "no_durable_change", reason: "metadata only" }] };
    options.validate?.(value); return value;
  } } as unknown as AgentRunner;
  await assert.rejects(triageQueuedEvents(store, { run: true, apply: true, runner: invalid }));
  assert.equal(store.queueCounts()["events.queued"], 1);
  const db = store.connect(); try {
    assert.equal((db.prepare("SELECT count(*) n FROM event_triage_decisions").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT count(*) n FROM event_triage_runs").get() as { n: number }).n, 0);
  } finally { db.close(); }
});

test("changed triage instructions re-review queued stale decisions once without reopening completed events", async () => {
  event("evt-new-protocol", { last_assistant_message: "NO_REPLY" });
  await triageQueuedEvents(store, { run: true, apply: true, runner: fake(false) });
  assert.equal((await triageQueuedEvents(store, { run: true, apply: true, runner: fake(true) })).reviewed, 0);
  const path = join(store.config._brain_home, "prompts", "event-triage-review.md");
  writeFileSync(path, readFileSync(path, "utf8") + "\nUpdated independent review protocol.\n");
  const result = await triageQueuedEvents(store, { run: true, apply: true, runner: fake(true) });
  assert.equal(result.reviewed, 1); assert.equal(result.noop_applied, 1);
  assert.equal((await triageQueuedEvents(store, { run: true, apply: true, runner: fake(true) })).reviewed, 0);
  const db = store.connect(); try { assert.equal((db.prepare("SELECT count(*) n FROM event_triage_runs").get() as { n: number }).n, 2); }
  finally { db.close(); }
});

test("legacy triage caches remain readable without migration and upgrade without losing prior audits", async () => {
  event("evt-old-cache", { last_assistant_message: "NO_REPLY" });
  await triageQueuedEvents(store, { run: true, apply: true, runner: fake(false) });
  const db = store.connect(); try {
    db.exec("ALTER TABLE event_triage_runs DROP COLUMN protocol_sha256; ALTER TABLE event_triage_decisions DROP COLUMN protocol_sha256");
  } finally { db.close(); }
  const before = readFileSync(store.path);
  const plan = await triageQueuedEvents(new Store(store.config, { readOnly: true }));
  assert.equal((plan.plan as { packet_events: number }).packet_events, 1);
  assert.deepEqual(readFileSync(store.path), before);
  store.initialize();
  const updated = await triageQueuedEvents(store, { run: true, apply: true, runner: fake(true) });
  assert.equal(updated.noop_applied, 1);
  const migrated = store.connect(); try { assert.equal((migrated.prepare("SELECT count(*) n FROM event_triage_runs").get() as { n: number }).n, 2); }
  finally { migrated.close(); }
});

test("a recorded truncated capture cannot be accepted as a content-free complete event", async () => {
  event("evt-prefix", { _truncated: true, _payload_prefix: "Only a captured prefix is available." });
  await assert.rejects(triageQueuedEvents(store, { run: true, apply: true, runner: fake(true) }), /incomplete original capture/);
  assert.equal(store.queueCounts()["events.queued"], 1);
});

test("an oversized complete event is routed to compilation and never classified from a prefix", async () => {
  event("evt-large", { fields: Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`unique-${i}`, i])) });
  const result = await triageQueuedEvents(store, { maxChars: 12000, run: true, apply: true, runner: { run: () => { throw new Error("must not call a model on an incomplete packet"); } } as unknown as AgentRunner });
  assert.equal(result.reviewed, 0); assert.equal(result.noop_applied, 0); assert.equal(result.oversized_event, "evt-large");
  assert.equal(store.queueCounts()["events.queued"], 1);
});

test("large numeric identifiers cannot be rounded by the triage transport", () => {
  const row: TriageRow = { id: "evt-number", event_type: "UserPromptSubmit", session_id: "fixture", cwd: root,
    payload_json: '{"identifier":9007199254740993}', created_at: "2020-01-01Z", priority: 1 };
  assert.throws(() => encodeEventTriage([row]), /numeric tokens/);
});

test("event compilation reviews every original window and marks done only after its tail", () => {
  store.config.worker = { event_window_chars: 12000 };
  event("evt-tail", { prompt: "prefix 😀\n".repeat(6000) + "TAIL: keep the required prerequisite" });
  const original = store.evidenceRecords(["evt-tail"])[0]!.text;
  let reviewed = ""; let complete = false; let count = 0;
  while (!complete && count++ < 20) {
    assert.equal(store.claimEventIds(["evt-tail"]).length, 1);
    const window = prepareEventWindow(store, store.evidenceRecords(["evt-tail"])[0]!);
    reviewed += window.record.text;
    complete = finishEventWindow(store, window);
    if (!complete) assert.equal(store.queueCounts()["events.queued"], 1);
  }
  assert.equal(reviewed, original); assert.ok(count > 1);
  assert.equal(store.queueCounts()["events.done"], 1);
  assert.ok(reviewed.endsWith('"}'));
});
