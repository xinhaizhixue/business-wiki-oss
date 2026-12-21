import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { backlog, progressData, progressSummary, type Lane } from "../src/maintenance-progress.js";
import { Publisher } from "../src/publisher.js";
import { type CheckpointParts, ReviewProgress } from "../src/review-continuation.js";
import { reviewSegments } from "../src/segment-review.js";
import { Store } from "../src/store.js";
import { maintenanceFixture, proposal, smallBudget, type MaintenanceFixture } from "./maintenance-fixture.js";

let fixture: MaintenanceFixture;
beforeEach(async () => {
  fixture = await maintenanceFixture();
});
afterEach(() => fixture.dispose());

function setup(lane: Lane) {
  const { page, config, store, segmentRunner } = fixture;
  const p = page("recheck-fairness");
  p.body = "Release only to the documented environment.\n".repeat(1050).trim();
  new Publisher(config, store).publish(proposal([p]), "review fixture");
  const current = store.wikiPage(p.slug)!;
  const visits: string[] = [];
  const latest = () => progressData(store, lane, p.slug) as CheckpointParts;
  const run = (respond: Parameters<typeof segmentRunner>[0], max = 80) =>
    reviewSegments(
      new Store(config, { readOnly: false }),
      segmentRunner((packet, role) => {
        visits.push(packet.segment);
        return respond(packet, role);
      }),
      current,
      lane,
      smallBudget,
      max,
    );
  const unavailable = (id: string) => ({ verdict: "needs_evidence", summary: "Missing date for " + id });
  const hold = () => run(({ segment }) => unavailable(segment));
  return { current, visits, latest, run, hold };
}

for (const lane of ["semantic", "deep", "applicability"] as const)
  test(lane + " rechecks all held segments in turn after restart, once per retry", async () => {
    const { current, visits, latest, hold } = setup(lane);
    const first = await hold();
    const order = [...visits];
    assert.ok(order.length >= 3);
    assert.equal(first.total, order.length + 1);
    assert.equal(first.awaiting_evidence, order.length);
    assert.equal(first.retry_in_seconds, 21600);
    assert.deepEqual(latest().held.map((r) => r.segment), order);
    visits.length = 0;
    for (const expected of [...order, ...order]) {
      const retry = await hold();
      assert.deepEqual(visits.splice(0), [expected]);
      assert.equal(retry.segment, expected);
      assert.ok(retry.input_chars && retry.estimated_tokens);
      assert.equal(retry.complete, false);
      assert.equal(retry.completed, 0);
      assert.equal(retry.awaiting_evidence, order.length);
      assert.equal(retry.retry_in_seconds, 21600);
      const [row] = progressSummary(fixture.store, lane).next as Array<Record<string, unknown>>;
      assert.equal(row!.segment, expected);
      assert.equal(row!.finding, "Missing date for " + expected);
      assert.equal(latest().held.at(-1)!.segment, expected);
    }
    assert.equal(backlog(fixture.store, lane).get(current.slug)?.attempts, 1 + order.length * 2);
    assert.deepEqual(fixture.store.wikiPage(current.slug), current);
  });

test("a later contradiction stops review even while the oldest segment still needs evidence", async () => {
  const { visits, latest, run, hold } = setup("semantic");
  await hold();
  const order = [...visits];
  await hold();
  const found = await run(({ segment }) => {
    assert.equal(segment, order[1]);
    return { verdict: "concern", summary: "The later clause explicitly excludes this rollout" };
  });
  assert.equal(found.reason, "review-concern");
  assert.equal(found.segment, order[1]);
  assert.equal(found.completed, 0);
  assert.equal(found.awaiting_evidence, order.length);
  assert.equal(found.complete, false);
  const before = latest();
  const invalid = await run(() => ({ checked: ["missing"] }));
  assert.equal(invalid.reason, "invalid-audit-output");
  assert.equal(invalid.segment, order[1]);
  assert.deepEqual(latest().held, before.held);
  assert.deepEqual(latest().passed, []);
});

test("an invalid response to a new packet cannot be paired with a different segment's finding", async () => {
  const { visits, run, latest } = setup("semantic");
  const result = await run(() => visits.length === 1
    ? { verdict: "needs_evidence", summary: "Missing a date on the first segment" }
    : { checked: ["wrong"] });
  assert.equal(result.reason, "invalid-audit-output");
  assert.equal(result.segment, visits[1]);
  assert.equal(result.awaiting_evidence, 1);
  assert.equal(latest().held[0]?.segment, visits[0]);
  const [row] = progressSummary(fixture.store, "semantic").next as Array<Record<string, unknown>>;
  assert.equal(row!.segment, visits[1]);
  assert.equal(row!.finding, null);
  const next = await run(() => {}, 1);
  assert.equal(next.segment, visits[1]);
  assert.equal(next.completed, 1);
  assert.equal(next.awaiting_evidence, 1);
  assert.deepEqual(latest().held.map((r) => r.segment), [visits[0]]);
});

test("out-of-order recovery keeps the final skeptic's original packet order and remaining debt", async () => {
  const { visits, latest, run, hold } = setup("deep");
  await hold();
  const order = [...visits];
  await hold();
  for (const [i, expected] of order.slice(1).entries()) {
    const answer = await run(() => {});
    assert.equal(answer.segment, expected);
    assert.equal(answer.attempts, 1);
    assert.equal(answer.complete, false);
    assert.equal(answer.retry_in_seconds, 21600);
    assert.deepEqual(latest().held.map((r) => r.segment), [...order.slice(i + 2), order[0]]);
    assert.equal(latest().passed.at(-1)?.segment, expected);
  }
  const last = await run(() => {}, 1);
  assert.equal(last.segment, order[0]);
  assert.equal(last.completed, order.length);
  assert.equal(last.awaiting_evidence, 0);
  assert.equal(last.complete, false);
  assert.deepEqual(latest().passed.map((r) => r.segment), order);
  const final = await run((packet, role) => {
    assert.equal(role, "skeptic");
    assert.equal(packet.phase, "coherence");
    assert.deepEqual(packet.units.slice(0, -1).map((u) => "digest" in u && u.digest), order);
  });
  assert.equal(final.complete, true);
  assert.equal(final.attempts, 1);
  assert.equal(backlog(fixture.store, "deep").size, 0);
});

test("unseen material and extended passages precede the oldest unresolved recheck", () => {
  const data: CheckpointParts = { passed: [], held: [] };
  const plan = [{}, { linked: { segment: "R2" } }, {}, {}];
  const progress = new ReviewProgress(data);
  const save = (i: number, segment: string) =>
    progress.save(i, { segment, checked: ["U"], summary: "Incomplete", verdict: "needs_evidence" });
  save(0, "S1");
  save(1, "S2");
  save(2, "S3");
  assert.equal(progress.next(plan, true), 3);
  save(3, "S4");
  assert.equal(progress.next(plan, false), 1);
  save(1, "R2");
  assert.equal(progress.next(plan, false), -1);
  assert.equal(progress.next(plan, true), 0);
  save(0, "S1");
  const restarted = new ReviewProgress({ passed: [], held: [] });
  restarted.restore(data, (row) => Number(row.segment.slice(1)) - 1);
  assert.equal(restarted.next(plan, true), 2);
  restarted.clear();
  assert.equal(restarted.next(plan, true), 0);
});
