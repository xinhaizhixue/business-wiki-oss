import assert from "node:assert/strict";
import test, { beforeEach, afterEach } from "node:test";
import { pageAudit } from "../src/audit-scope.js";
import type { BusinessWikiConfig, WikiPage } from "../src/contracts.js";
import { boundedStructuralAudit, Doctor } from "../src/doctor.js";
import { progressData } from "../src/maintenance-progress.js";
import { Publisher } from "../src/publisher.js";
import { reviewSegments } from "../src/segment-review.js";
import { Store } from "../src/store.js";
import { maintenanceFixture, proposal, smallBudget, type MaintenanceFixture } from "./maintenance-fixture.js";

let config: BusinessWikiConfig;
let store: Store;
let source: string;
let page: MaintenanceFixture["page"];
let segmentRunner: MaintenanceFixture["segmentRunner"];
let dispose: MaintenanceFixture["dispose"];
beforeEach(async () => {
  ({ config, store, source, page, segmentRunner, dispose } = await maintenanceFixture());
});
afterEach(() => dispose());

type Finding = { kind: string; target: string; severity: string; message: string };
function auditReport(issues: Finding[]) {
  return {
    kind: "structural",
    status: issues.some((i) => i.severity === "error") ? "unhealthy" : "healthy",
    generation_id: store.getState("current_generation"),
    issues,
  };
}

function auditFixture() {
  config.health = { segments_per_run: 1, max_prompt_chars: 20000, max_prompt_tokens: 5000 };
  const large = {
    ...page("long-review"),
    body: "The release gate applies to this environment.\n".repeat(1050).trim(),
  };
  new Publisher(config, store).publish(proposal([large]), "review snapshot");
  return store.wikiPage(large.slug)!;
}

const elsewhere = {
  kind: "supplementary-page-source",
  severity: "info",
  target: "some-other-page",
  message: "Further reading",
};
const localWarning = {
  kind: "orphan",
  severity: "warning",
  target: "long-review",
  message: "No inbound links",
};

test("scoped reports include every relevant issue and every global error without sending private details", () => {
  const all = Array.from({ length: 30 }, (_, i) => ({ ...localWarning, message: "private detail " + i }));
  const integrity = { kind: "sqlite-integrity", target: "", severity: "error", message: "private detail" };
  const record = {
    kind: "source-integrity",
    target: "an-original",
    severity: "error",
    message: "private detail",
  };
  const relevant = [...all, integrity, record];
  const input = pageAudit(auditReport([...relevant, elsewhere]), localWarning.target);
  assert.deepEqual(input.counts, {
    "orphan:warning": 30,
    "sqlite-integrity:error": 1,
    "source-integrity:error": 1,
  });
  assert.doesNotMatch(JSON.stringify(input), /private detail|an-original/);
  assert.deepEqual(input, pageAudit(auditReport([...relevant].reverse()), localWarning.target));
  all.at(-1)!.message = "different beyond the bounded sample";
  assert.notEqual(input.findings, pageAudit(auditReport(relevant), localWarning.target).findings);
});

for (const deep of [true, false])
  test(
    "unrelated structural counts cannot restart a " + (deep ? "deep" : "semantic") + " review",
    async () => {
      const original = auditFixture();
      const ids: string[] = [];
      const runner = segmentRunner((packet) => {
        ids.push(packet.segment);
        if (ids.length === 1) return { verdict: "needs_evidence", summary: "Need original evidence" };
      });
      const run = (issues: Finding[]) =>
        new Doctor(config, new Store(config, { readOnly: false }), runner).semantic(
          deep,
          auditReport(issues),
        );
      const initial = await run([...Array<Finding>(205).fill(elsewhere), localWarning]);
      assert.equal((initial.segment as { awaiting_evidence: number }).awaiting_evidence, 1);
      await run([localWarning, ...Array<Finding>(204).fill(elsewhere)]);
      const next = await run([localWarning]);
      assert.deepEqual(
        ids.map((s) => s.split("-")[0]),
        ["S1", "S2", "S3"],
      );
      assert.equal((next.segment as { completed: number }).completed, 2);
      assert.equal((next.segment as { awaiting_evidence: number }).awaiting_evidence, 1);
      assert.equal((next.coverage as { audited_pages: number }).audited_pages, 0);
      assert.deepEqual(store.wikiPage(original.slug), original);
    },
  );

test("page issues, global errors and their changed details invalidate a segment even when totals match", async () => {
  auditFixture();
  const ids: string[] = [];
  const runner = segmentRunner((packet) => {
    ids.push(packet.segment);
  });
  const run = (...issues: Finding[]) => new Doctor(config, store, runner).semantic(true, auditReport(issues));
  await run({ ...localWarning, target: "other" });
  await run(localWarning);
  await run({ ...localWarning, message: "A different warning" });
  const blocking = { ...elsewhere, severity: "error", kind: "missing-evidence" };
  assert.equal((await run(blocking)).status, "unhealthy");
  assert.equal((await run({ ...blocking, target: "another-page" })).status, "unhealthy");
  await run();
  assert.equal(ids.length, 6);
  assert.ok(ids.every((s) => s.startsWith("S1-")));
  assert.equal(new Set(ids.slice(0, -1)).size, 5);
  assert.equal(ids.at(-1), ids[0]); // The original page and scope are identical again.
});

async function previousAudit(issues: Finding[], saveReport = true) {
  const p = auditFixture();
  const report = auditReport(issues);
  if (saveReport)
    store.recordHealth("structural", report.status, report, report.generation_id, new Date().toISOString());
  let calls = 0;
  const old = await reviewSegments(
    store,
    segmentRunner(() => {
      if (++calls === 2) return { verdict: "needs_evidence", summary: "Need a later condition" };
    }),
    p,
    "deep",
    smallBudget,
    2,
    {
      structural: {
        status: report.status,
        counts: boundedStructuralAudit(report, new Set([p.slug])).issue_counts,
      },
    },
  );
  assert.equal(old.completed, 1);
  assert.equal(old.awaiting_evidence, 1);
  return p;
}

type SavedReview = {
  fingerprint: string;
  passed: { segment: string; checked: string[] }[];
  held: { segment: string }[];
};
function savedReview(p: WikiPage) {
  return progressData(store, "deep", p.slug) as SavedReview;
}
function resumeAudit(issues: Finding[], ids: string[]) {
  return new Doctor(
    config,
    new Store(config, { readOnly: false }),
    segmentRunner((packet) => {
      ids.push(packet.segment);
    }),
  ).semantic(true, auditReport(issues));
}

test("upgrade verifies the prior report and preserves exact old receipts through another restart", async () => {
  const p = await previousAudit([localWarning, elsewhere]);
  const before = savedReview(p),
    ids: string[] = [];
  await resumeAudit([localWarning], ids);
  const current = savedReview(p);
  assert.notEqual(current.fingerprint, before.fingerprint);
  assert.deepEqual(current.held, before.held);
  assert.deepEqual(current.passed[0], before.passed[0]);
  assert.equal(current.passed.length, 2);
  const db = store.connect();
  try {
    db.exec("DELETE FROM health_runs WHERE kind='structural'");
  } finally {
    db.close();
  }
  const next = await resumeAudit([elsewhere, localWarning, elsewhere], ids);
  assert.equal(savedReview(p).fingerprint, current.fingerprint);
  assert.deepEqual(
    ids.map((s) => s.split("-")[0]),
    ["S3", "S4"],
  );
  assert.deepEqual(savedReview(p).held, before.held);
  assert.deepEqual(savedReview(p).passed[0], before.passed[0]);
  assert.equal((next.coverage as { audited_pages: number }).audited_pages, 0);
  const retry = store.connect();
  try {
    retry.exec("UPDATE maintenance_progress SET retry_at=NULL WHERE kind='deep'");
  } finally {
    retry.close();
  }
  await resumeAudit([], ids);
  assert.match(ids.at(-1)!, /^S1-/);
  assert.equal(savedReview(p).held.length, 0);
});

for (const change of [
  "no history",
  "corrupt history",
  "moved finding",
  "changed evidence",
  "invalid keys",
  "wrong identity",
  "changed budget",
]) {
  test("legacy segment recovery rechecks unverifiable work after " + change, async () => {
    const p = await previousAudit([elsewhere], change !== "no history");
    if (change === "changed budget")
      config.health = { ...(config.health as object), max_prompt_chars: 21000 };
    const db = store.connect();
    try {
      if (change === "corrupt history")
        db.exec("UPDATE health_runs SET report_json='{' WHERE kind='structural'");
      if (change === "changed evidence")
        db.prepare("UPDATE sources SET extracted_text=extracted_text || ' updated' WHERE id=?").run(source);
      if (change === "invalid keys" || change === "wrong identity") {
        const bad = savedReview(p);
        if (change === "invalid keys") bad.passed[0]!.checked = ["U999"];
        else bad.fingerprint = "0".repeat(64);
        db.prepare("UPDATE maintenance_progress SET progress_json=? WHERE kind='deep' AND slug=?").run(
          JSON.stringify(bad),
          p.slug,
        );
      }
    } finally {
      db.close();
    }
    const ids: string[] = [];
    const result = await resumeAudit(
      [change === "moved finding" ? { ...elsewhere, target: p.slug } : elsewhere],
      ids,
    );
    assert.equal(ids.length, 1);
    assert.match(ids[0]!, /^S1-/);
    assert.equal(savedReview(p).held.length, change === "invalid keys" ? 1 : 0);
    assert.equal((result.coverage as { audited_pages: number }).audited_pages, 0);
  });
}
