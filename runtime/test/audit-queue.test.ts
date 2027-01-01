import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AgentRunner } from "../src/agent.js";
import { AgentBudgetExhausted } from "../src/agent-budget.js";
import { auditTurn, readAuditCursor } from "../src/audit-queue.js";
import { Doctor, healthDue } from "../src/doctor.js";
import { backlog, deferPage, progressSummary } from "../src/maintenance-progress.js";
import { Publisher } from "../src/publisher.js";
import { Store } from "../src/store.js";
import { maintenanceFixture, proposal } from "./maintenance-fixture.js";

type Kind = "semantic" | "deep";

async function fixture(t: TestContext, slugs: string[], kind: Kind = "semantic") {
  const { store, config, page, source, segmentRunner, dispose } = await maintenanceFixture();
  t.after(dispose);
  config.health = { semantic_batch_pages: 1, deep_batch_pages: 1, segments_per_run: 2 };
  const publisher = new Publisher(config, store);
  for (let i = 0; i < slugs.length; i += 20)
    publisher.publish(proposal(slugs.slice(i, i + 20).map(page)), "fixture");
  const state = "health_sweep_" + kind;
  let calls = 0;
  const pass = segmentRunner(() => { calls++; });
  const run = (runner = pass) => new Doctor(config, new Store(config, { readOnly: false }), runner).semantic(kind === "deep");
  const queue = () => backlog(store, kind);
  function enqueue(slug: string, reason = "needs-evidence", wait = false) {
    deferPage(store, kind, store.wikiPage(slug)!, reason, {}, 21600, true);
    const db = store.connect();
    try {
      const date = new Date(Date.UTC(2020, 0, 1, 0, slugs.indexOf(slug))).toISOString();
      db.prepare("UPDATE maintenance_progress SET updated_at=?,retry_at=coalesce(?,retry_at) WHERE kind=? AND slug=?")
        .run(date, wait ? null : date, kind, slug);
    } finally { db.close(); }
  }
  return { store, config, source, run, enqueue, queue, state, calls: () => calls, generation: store.getState("current_generation"), segmentRunner };
}

const segment = (result: Record<string, unknown>) => result.segment as { slug: string; reason: string } | null;
const coverage = (result: Record<string, unknown>) => result.coverage as Record<string, unknown>;
function reject(error: Error) {
  return { async run() { throw error; } } as unknown as AgentRunner;
}

for (const kind of ["semantic", "deep"] as const) {
  test(kind + " resumes a normal rotation even with due work at the end of a legacy sweep", async t => {
    const old = Array.from({ length: 8 }, (_, i) => "old-" + i);
    const f = await fixture(t, ["a", ...old, "z"], kind);
    for (const slug of old) f.enqueue(slug);
    f.enqueue("z", "isolated-single-page");
    f.store.setState(f.state, JSON.stringify({ after_slug: "z", scan_complete: true, segment_turn: true }));
    const checked: string[] = [];
    let normal = 0;
    for (let n = 1; n <= 24 && f.queue().size; n++) {
      const result = await f.run();
      const c = coverage(result);
      if (segment(result)) checked.push(segment(result)!.slug);
      else if (!normal) {
        normal = n;
        assert.deepEqual(c.audited_slugs, ["a"]);
      }
      assert.equal(c.pending_pages, f.queue().size);
      if (f.queue().size) assert.equal(c.sweep_complete, false);
    }
    assert.deepEqual(checked, ["z", ...old]);
    assert.equal(normal, 5);
    assert.equal(f.calls(), 18, "each deferred page needs both the segment and final review");
    assert.equal(f.queue().size, 0);
    assert.equal(f.store.getState("current_generation"), f.generation);
  });
}

test("promotion cannot displace the oldest page twice across restarts or a new ordinary failure", async t => {
  const f = await fixture(t, ["a", "b", "c", "old", "older", "x", "y"]);
  f.enqueue("old");
  f.enqueue("older");
  f.enqueue("x", "isolated-single-page");
  f.enqueue("y", "isolated-single-page");
  f.store.setState(f.state, JSON.stringify({ segment_turn: true }));
  const failed = await f.run(f.segmentRunner(() => { throw new Error("timed out"); }));
  assert.equal(segment(failed)!.slug, "x");
  assert.equal(segment(failed)!.reason, "review-unavailable");
  assert.ok(f.queue().get("x")!.retryAt);
  await assert.rejects(f.run(reject(new Error("invalid JSON"))), /invalid JSON/);
  assert.equal(f.queue().get("a")!.reason, "isolated-single-page");
  assert.equal(segment(await f.run())!.slug, "old");
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["b"]);
  assert.equal(segment(await f.run())!.slug, "y");
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["c"]);
  assert.equal(segment(await f.run())!.slug, "older");
  assert.deepEqual([...f.queue().keys()].sort(), ["a", "x"]);
});

test("an expired first summary retry gets a bounded turn even behind a large queue across restarts", async t => {
  const old = Array.from({ length: 16 }, (_, i) => "old-" + i);
  const f = await fixture(t, ["a", "b", "cooling", ...old, "retry"]);
  for (const slug of old) f.enqueue(slug, "invalid-audit-output");
  f.enqueue("cooling", "invalid-audit-output", true);
  f.enqueue("retry", "invalid-audit-output");
  const db = f.store.connect();
  try {
    db.exec(`UPDATE maintenance_progress SET attempts=5,progress_json='{"summaryFailures":1}'
      WHERE slug IN ('retry','cooling')`);
  } finally { db.close(); }
  f.store.setState(f.state, JSON.stringify({ segment_turn: true }));
  for (const slug of ["retry", old[0], old[1]]) {
    const report = await f.run();
    assert.equal(segment(report)?.slug, slug);
    assert.deepEqual(coverage(report).audited_slugs, [slug]);
    assert.equal(coverage(report).sweep_complete, false);
  }
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["a"]);
  assert.equal(segment(await f.run())?.slug, old[2]);
  assert.equal(f.queue().get("cooling")?.attempts, 5);
  assert.equal(f.calls(), 8);
});

test("a provider timeout with no usable receipt gets a turn after cooldown and still owes the oldest gap", async t => {
  const f = await fixture(t, ["a", "b", "earlier", "later", "offline", "cooling"]);
  f.enqueue("earlier");
  f.enqueue("later");
  f.enqueue("cooling", "review-unavailable", true);
  f.enqueue("offline", "review-unavailable");
  f.store.setState(f.state, JSON.stringify({ segment_turn: true }));
  assert.equal(segment(await f.run())?.slug, "offline");
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["a"]);
  assert.equal(segment(await f.run())?.slug, "earlier");
  assert.ok(f.queue().get("cooling")?.retryAt);
});

test("overdue packet retries and final checks share turns with old gaps and the ordinary scan", async t => {
  const gaps = Array.from({ length: 48 }, (_, i) => "gap-" + i);
  const f = await fixture(t, ["a", "b", ...gaps, "cooling", "keys", "final"], "deep");
  for (const slug of gaps) f.enqueue(slug);
  f.enqueue("cooling", "invalid-audit-output", true);
  f.enqueue("keys", "invalid-audit-output");
  f.enqueue("final", "in-progress");
  const db = f.store.connect();
  try {
    db.exec(`UPDATE maintenance_progress SET attempts=0, retry_at=NULL WHERE reason='needs-evidence';
      UPDATE maintenance_progress SET attempts=8,progress_json='{"segment":"S2-123","keyFailures":3}'
        WHERE reason='invalid-audit-output';
      UPDATE maintenance_progress SET progress_json='{"passed":[{},{}],"total":3,"held":[]}' WHERE slug='final'`);
  } finally { db.close(); }
  f.store.setState(f.state, JSON.stringify({ segment_turn: true }));
  // The artificial final receipt is not valid. Priority is not proof.
  assert.equal(segment(await f.run())?.slug, "keys");
  assert.equal(segment(await f.run())?.slug, gaps[0]);
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["a"]);
  assert.equal(segment(await f.run())?.slug, "final");
  assert.equal(f.calls(), 6);
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["b"]);
  assert.equal(segment(await f.run())?.slug, gaps[1]);
  assert.equal(f.queue().get("cooling")?.attempts, 8);
});

test("slices still unseen after a missing-evidence finding share the bounded continuation turns", async t => {
  const f = await fixture(t, ["a", "b", "gap", "x", "y", "z"]);
  for (const slug of ["gap", "x", "y", "z"]) f.enqueue(slug);
  const db = f.store.connect();
  try {
    db.exec(`UPDATE maintenance_progress SET attempts=0,retry_at=NULL,
      progress_json='{"held":[{}],"passed":[],"total":3}' WHERE slug!='gap'`);
  } finally { db.close(); }
  const state = { segment_turn: true };
  const queue = f.queue();
  const hashes = new Map([...queue].map(([slug, row]) => [slug, row.pageHash]));
  const productive = auditTurn({ ...state, after_slug: "a" }, [{ slug: "a" }, { slug: "b" }], hashes, queue);
  assert.equal(productive.deferred, true);
  assert.equal(productive.deferredState.segment_turn, false, "productive scans keep alternating turns");
  f.store.setState(f.state, JSON.stringify(state));
  // A scheduling hint never proves review. Both the actual slice and the
  // independent final check must still be read for every selected page.
  assert.equal(segment(await f.run())?.slug, "x");
  assert.equal(segment(await f.run())?.slug, "gap");
  assert.equal(segment(await f.run())?.slug, "y");
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["a"]);
  assert.equal(f.calls(), 6);
  assert.deepEqual([...f.queue().keys()], ["z"]);
});

test("a productive partial scan can continue sooner but a held tail cannot spin", async t => {
  const f = await fixture(t, ["a", "b", "c", "held"]);
  f.config.health = { semantic_batch_pages: 2 };
  deferPage(f.store, "semantic", f.store.wikiPage("held")!, "needs-evidence", {}, 21600);
  const dueAfter = (minutes: number) => {
    const db = f.store.connect();
    try {
      db.prepare("UPDATE health_runs SET finished_at=? WHERE kind='semantic'")
        .run(new Date(Date.now() - minutes * 60000).toISOString());
    } finally { db.close(); }
    return healthDue(f.config, f.store, "semantic");
  };
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["a", "b"]);
  assert.equal(dueAfter(29), false);
  assert.equal(dueAfter(31), true);
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["c"]);
  assert.equal(dueAfter(31), false);
  assert.equal(dueAfter(61), true);
  assert.equal(f.calls(), 0);
});

test("a split deep audit cannot wake unrelated work for a missing or held boundary", async t => {
  const f = await fixture(t, ["a", "b", "held", "unrelated"], "deep");
  deferPage(f.store, "deep", f.store.wikiPage("held")!, "needs-evidence", {}, 21600);
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["a"]);
  const state = readAuditCursor(f.store, "deep");
  const finished = Date.parse(String(f.store.latestHealth("deep")!.finished_at));
  t.mock.method(Date, "now", () => finished + 300_000);
  for (const field of ["retry_through_slug", "single_until"]) {
    for (const boundary of ["a", "gone", "held", "b"]) {
      f.store.setState(f.state, JSON.stringify({ ...state, [field]: boundary }));
      assert.equal(healthDue(f.config, f.store, "deep"), boundary === "b", field + " " + boundary);
    }
  }
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["b"]);
  assert.equal(readAuditCursor(f.store, "deep").single_until, undefined);
  assert.equal(readAuditCursor(f.store, "deep").retry_through_slug, undefined);
  assert.equal(healthDue(f.config, f.store, "deep"), false);
  assert.equal(f.queue().get("held")?.waitingForEvidence, true);
});

test("only actionable debt accelerates a partial sweep, including corrected citations and elapsed retries", async t => {
  const f = await fixture(t, ["a", "held", "timed"], "deep");
  deferPage(f.store, "deep", f.store.wikiPage("held")!, "needs-evidence", {}, 21600);
  deferPage(f.store, "deep", f.store.wikiPage("timed")!, "review-concern", {}, 21600);
  const first = await f.run();
  const debt = first.backlog as Record<string, number>;
  assert.deepEqual([debt.ready, debt.cooling, debt.waiting_for_evidence], [0, 1, 1]);
  const due = () => healthDue(f.config, f.store, "deep");
  const db = f.store.connect();
  try {
    const age = (minutes: number) => db.prepare("UPDATE health_runs SET finished_at=? WHERE kind='deep'")
      .run(new Date(Date.now() - minutes * 60000).toISOString());
    age(61);
    assert.equal(due(), true, "the normal batch interval still applies");
    age(6);
    assert.equal(due(), false);
    db.exec("UPDATE maintenance_progress SET retry_at='2020-01-01T00:00:00.000Z' WHERE slug='timed'");
    assert.equal(due(), true);
    db.exec("UPDATE maintenance_progress SET retry_at='2099-01-01T00:00:00.000Z' WHERE slug='timed'");
    assert.equal(due(), false);
    db.prepare("UPDATE sources SET extracted_text=extracted_text || ' correction' WHERE id=?").run(f.source);
    assert.equal(due(), true);
    assert.equal(progressSummary(f.store, "deep").ready, 2);
    age(1);
    assert.equal(due(), false, "do not spin on a recent attempt");
  } finally { db.close(); }
  assert.equal(f.calls(), 0);
  assert.equal(f.queue().size, 2);
});

test("a missing cited passage remains visible without repeatedly opening an unchanged empty record", async t => {
  const f = await fixture(t, ["empty"]);
  const update = (text: string) => {
    const db = f.store.connect();
    try { db.prepare("UPDATE sources SET extracted_text=? WHERE id=?").run(text, f.source); }
    finally { db.close(); }
  };
  const text = f.store.evidenceRecords([f.source])[0]!.text;
  update("");
  assert.equal(segment(await f.run())?.reason, "missing-cited-evidence");
  assert.equal(f.queue().get("empty")?.waitingForEvidence, true);
  assert.equal(segment(await f.run()), null);
  assert.equal(f.calls(), 0);
  update(text);
  assert.equal(f.queue().get("empty")?.retryAt, null);
  assert.equal(segment(await f.run())?.reason, "reviewed");
  assert.equal(f.queue().size, 0);
});

test("isolating the final page updates coverage and keeps the original page in cooldown", async t => {
  const f = await fixture(t, ["a"]);
  const before = f.store.wikiPage("a");
  await assert.rejects(f.run(reject(new Error("invalid JSON"))), /invalid JSON/);
  const error = JSON.parse(String(f.store.latestHealth("semantic")!.report_json));
  assert.equal(error.coverage.scan_complete, true);
  assert.equal(error.coverage.sweep_complete, false);
  assert.equal(error.coverage.pending_pages, 1);
  assert.equal(error.coverage.audited_pages, 0);
  assert.deepEqual(error.coverage.attempted_slugs, ["a"]);
  const cooling = await f.run();
  assert.equal(segment(cooling), null);
  assert.equal(coverage(cooling).attempted_pages, 0);
  assert.equal(coverage(cooling).sweep_complete, false);
  assert.equal(f.queue().get("a")!.attempts, 1);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.store.wikiPage("a"), before);
});

test("a failed or budget-deferred final batch does not advance the saved or reported cursor", async t => {
  const f = await fixture(t, ["a", "b"]);
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["a"]);
  const checkpoint = f.store.getState(f.state);
  const budget = await f.run(reject(new AgentBudgetExhausted("requests")));
  await assert.rejects(f.run(reject(new Error("offline"))), /offline/);
  const error = JSON.parse(String(f.store.latestHealth("semantic")!.report_json));
  for (const result of [budget, error]) {
    const c = coverage(result);
    assert.equal(c.attempted_pages, 1);
    assert.equal(c.audited_pages, 0);
    assert.equal(c.remaining_pages, 1);
    assert.equal(c.next_offset, 1);
    assert.equal(c.scan_complete, false);
    assert.equal(c.sweep_complete, false);
  }
  assert.equal(f.store.getState(f.state), checkpoint);
  assert.equal(f.queue().size, 0);
  assert.deepEqual(coverage(await f.run()).audited_slugs, ["b"]);
});

test("a missing or corrupt cursor respects exact retry times, changed pages and previous attempts", async t => {
  const f = await fixture(t, ["a", "old", "z"]);
  f.enqueue("old");
  f.enqueue("z", "isolated-single-page", true);
  f.store.setState(f.state, "{");
  const sweep = readAuditCursor(f.store, "semantic");
  assert.deepEqual(sweep, {});
  const queue = f.queue();
  const row = queue.get("z")!;
  const due = Date.parse(row.retryAt!);
  const hashes = new Map([...queue].map(([slug, item]) => [slug, item.pageHash]));
  const pick = (time: number) => auditTurn(sweep, [{ slug: "a" }, ...queue.values()], hashes, queue, time).pending?.slug;
  assert.equal(pick(due - 1), "old");
  assert.equal(pick(due), "z");
  hashes.set("z", "updated");
  assert.equal(pick(due - 1), "z");
  row.attempts++;
  assert.equal(pick(due), "old");
  assert.equal(f.queue().size, 2);
});

test("large queue summaries include an isolated failure without changing queue order", async t => {
  const slugs = Array.from({ length: 13 }, (_, i) => "queued-" + i);
  const f = await fixture(t, ["a", ...slugs]);
  for (const slug of slugs) f.enqueue(slug, "needs-evidence", true);
  await assert.rejects(f.run(reject(new Error("invalid JSON"))), /invalid JSON/);
  const summary = progressSummary(f.store, "semantic");
  const rows = summary.next as { slug: string }[];
  assert.equal(summary.pending, 14);
  assert.equal(rows.length, 12);
  assert.ok(rows.some(row => row.slug === "a"));
  assert.equal([...f.queue().keys()].at(-1), "a");
});

test("a continuously due queue shares rotations with normal pages without requiring an empty turn", async t => {
  const f = await fixture(t, ["a", "b", "z"]);
  f.enqueue("z");
  const queue = f.queue();
  const hashes = new Map([["z", queue.get("z")!.pageHash]]);
  const pages = [{ slug: "a" }, { slug: "b" }, { slug: "z" }];
  let sweep: Record<string, unknown> = { after_slug: "z", scan_complete: true };
  let consecutive = 0;
  let ordinary = 0;
  for (let n = 0; n < 100; n++) {
    const turn = auditTurn(sweep, pages, hashes, queue);
    if (turn.deferred) {
      assert.equal(turn.pending?.slug, "z");
      assert.ok(++consecutive <= 4);
      sweep = { ...sweep, ...turn.deferredState };
    } else {
      assert.ok(consecutive > 0);
      assert.equal(turn.eligible[0]!.slug, ordinary++ % 2 ? "b" : "a");
      consecutive = 0;
      const end = turn.eligible.length === 1;
      sweep = { ...turn.ordinaryState, after_slug: end ? "z" : "a", scan_complete: end };
    }
  }
  assert.ok(ordinary >= 25);
  // There is no competing normal page in this library. Continue reviewing.
  const only = auditTurn({ after_slug: "z", tail_turns: 4, scan_complete: true }, [{ slug: "z" }], hashes, queue);
  assert.equal(only.deferred, true);
  assert.equal(only.pending?.slug, "z");
});

test("unrelated publication after a completed scan reaches a new page before another tail turn", async t => {
  const f = await fixture(t, ["a", "b", "c"]);
  f.enqueue("b");
  f.store.setState(f.state, JSON.stringify({
    generation_id: "previous", after_slug: "b", segment_turn: false, scan_complete: true, tail_turns: 3,
  }));
  const result = await f.run();
  assert.deepEqual(coverage(result).audited_slugs, ["c"]);
  assert.equal(coverage(result).generation_changed_since_previous_batch, true);
  assert.equal(coverage(result).sweep_complete, false);
  assert.equal(segment(await f.run())!.slug, "b");
});
