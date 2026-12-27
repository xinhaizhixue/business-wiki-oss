import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { ExclusiveLease } from "../src/lease.js";
import { schedulerArtifacts } from "../src/scheduler.js";
import { sha256 } from "../src/util.js";
import { VERSION } from "../src/version.js";
import { workerReceipt } from "../src/worker-receipt.js";

const privateText = "PRIVATE_FIXTURE_NEVER_LOG";
const receipt = (result: Record<string, unknown>) => {
  const json = JSON.stringify(workerReceipt(result), null, 2);
  assert.ok(!json.includes(privateText));
  assert.ok(Buffer.byteLength(json) < 32_768);
  assert.ok(json.split("\n").every(line => line.length < 256));
  return JSON.parse(json);
};

test("a scheduled receipt retains every batch total without writing raw reports or pages", () => {
  const detail = { message: privateText, slug: privateText, severity: "error" };
  const highVolume = Array(12_500).fill(detail);
  const report = {
    status: "healthy", kind: "structural", issues: highVolume, generation_id: privateText,
    details: { findings: highVolume }, error: undefined,
  };
  const input = {
    storage_tiers: { enabled: true, applied: true, changed: 12500, plan: highVolume },
    sources: Array(1000).fill({ published: true, health: report, reason: privateText }),
    events: [{ published: false, deferred: 3, reason: "requests" }, { failed: true, error: "timeout " + privateText }],
    health: [report], lark_collector: { status: "degraded", new_sources: 12, alert_required: true, alert_message: privateText },
    context_index: { attempted: 14, indexed: 12, published: true, calls: 4, groups: [detail], deferred: [{ ...detail, reason: "conflict" }, detail] },
    connectors: [{ errors: [detail] }], agent_budget: { calls: 45, max_calls: 96 },
    queue: { "sources.done": 200, [privateText]: 20 }, pending: 3, source_coverage: { pending: 1, recent: highVolume },
  };
  const out = receipt(input);
  assert.equal(out.version, VERSION);
  assert.equal(out.health[0].error_count, 12500);
  assert.equal(out.storage_tiers.changed, 12500);
  assert.deepEqual(out.ingestion.sources, { batches: 1000, published: 1000, failed: 0, deferred: 0, errors: {}, reasons: { other: 1000 } });
  assert.deepEqual(out.ingestion.events, { batches: 2, published: 0, failed: 1, deferred: 3, errors: { "agent-timeout": 1 }, reasons: { requests: 1 } });
  assert.deepEqual(out.context_index.deferred_reasons, { conflict: 1, other: 1 });
  assert.equal(out.context_index.calls, 4);
  assert.deepEqual(out.queue, { "sources.done": 200 });
  assert.equal(out.pending, 3);
  assert.equal(out.source_coverage.pending, 1);
  assert.equal(out.agent_budget.calls, 45);
  assert.equal(out.connectors.errors, 1);
  assert.equal(out.lark_collector.alert_required, true);
  assert.equal(out.lark_collector.status, "degraded");
  assert.equal(input.storage_tiers.plan.length, 12500);
  assert.equal(input.sources[0].health.issues[0].message, privateText);
});

test("held checks stay pending, publication is distinct and correlation keys survive later runs", () => {
  const at = "2026-12-15T10:35:13.290Z";
  const page = sha256(privateText).slice(0, 32);
  const audit = {
    kind: "deep", status: "partial", decision: "no-change", phase: "segmented-review",
    coverage: { attempted_pages: 1, attempted_slugs: [privateText], audited_pages: 0, sweep_complete: false },
    segment: { slug: privateText, reason: "needs-evidence", segment: privateText + "1", completed: 0, total: 12,
      awaiting_evidence: 2, complete: false, retry_in_seconds: 0, finding: privateText },
    backlog: { pending: 7, oldest_at: at, next: [privateText] },
  };
  const held = receipt({ health: [audit] }).health[0];
  assert.equal(held.segment.page_key, page);
  assert.notEqual(held.segment.segment_key, page);
  assert.equal(held.segment.retry_in_seconds, 0);
  assert.equal(held.segment.awaiting_evidence, 2);
  assert.equal(held.segment.complete, false);
  assert.equal(held.backlog.oldest_at, at);
  assert.deepEqual(held.coverage.attempted_keys, [page]);
  assert.equal(held.coverage.audited_pages, 0);
  const done = receipt({ health: [{ kind: "deep", status: "healthy", published: { published: true },
    coverage: { audited_pages: 1, audited_slugs: [privateText] } }] }).health[0];
  assert.deepEqual(done.coverage.audited_keys, [page]);
  assert.equal(done.published.published, true);
  assert.equal(done.coverage.audited_pages, 1);
});

test("unexpected inputs cannot add log keys, inject lines or hide clipping and validation failures", () => {
  const raw = {
    kind: "deep", status: "error", error: "Agent output is not valid JSON " + privateText,
    coverage: { audited_slugs: Array(30).fill(privateText), attempted_slugs: Array(30).fill(privateText) },
    backlog: { oldest_at: privateText, pending: privateText }, reason: "__proto__",
    segment: { reason: privateText + "\n}", slug: [privateText], retry_in_seconds: privateText },
  };
  const out = receipt({ health: Array(1000).fill(raw), timed_out: true, stop_reason: "max_run_seconds" });
  assert.equal(out.health_omitted, 992);
  assert.equal(out.health[0].coverage.keys_omitted, 12);
  assert.equal(out.health[0].error, "invalid-output");
  assert.equal(out.health[0].reason, "other");
  assert.equal(out.timed_out, true);
  assert.equal(out.stop_reason, "max_run_seconds");
  assert.equal(receipt({ error: new Error("possible secret or personal identifier " + privateText), status: "error" }).error, "sensitive-content");
});

test("remote jobs and update preemption do not appear as successful local runs", () => {
  const remote = receipt({ remote: true, delivery: { pending: 3, paused: 1, sent: 2, requests: [privateText] } });
  assert.equal(remote.remote, true);
  assert.equal(remote.delivery.paused, 1);
  assert.equal(remote.health, undefined);
  const skipped = receipt({ skipped: true, reason: "update-preempted" });
  assert.equal(skipped.reason, "update-preempted");
  assert.equal(skipped.queue, undefined);
});

test("managed jobs select receipts while a manual CLI run keeps its full result and lock behavior", () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-receipt-"));
  try {
    const home = String(initializeWorkspace(root, { rootsMode: "none" }).brain_home);
    const artifacts = schedulerArtifacts(loadConfig(home)) as { names: { service: string }; systemd: Record<string,string>; launchd: string };
    assert.match(artifacts.systemd[artifacts.names.service]!, /ExecStart=.* work --receipt\n/);
    assert.match(artifacts.launchd, /<string>work<\/string><string>--receipt<\/string>/);
    const invoke = (...args: string[]) => {
      const run = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "--brain-home", home, "work", "--no-health", "--max-rounds", "1", ...args], {
        cwd: root, env: { ...process.env, HOME: root, BUSINESS_WIKI_OSS_MACHINE_HOME: join(root, "machine"), BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" },
        encoding: "utf8", timeout: 30000,
      });
      assert.equal(run.status, 0, run.stderr);
      return run.stdout;
    };
    const full = JSON.parse(invoke());
    assert.ok(Array.isArray(full.sources));
    assert.equal(full.receipt, undefined);
    const compact = JSON.parse(invoke("--receipt"));
    assert.equal(compact.receipt, "worker-v1");
    assert.equal(compact.version, VERSION);
    assert.equal(compact.ingestion.sources.batches, 0);
    assert.equal(compact.pending, full.pending);
    const lock = new ExclusiveLease(join(home, "state", "worker.lock"), "Business Wiki Worker");
    lock.acquire();
    try {
      assert.equal(invoke(), "");
      assert.equal(JSON.parse(invoke("--receipt")).reason, "worker-busy");
    } finally { lock.release(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("scheduled checks expose freshness counters and deferrals without evidence", () => {
  const data = receipt({
    claim_freshness: { checked_claims: 52, duration_ms: 284, skipped: true,
      reason: "repository and generation fingerprint unchanged",
      counts: { fresh: 32, stale: 8, unknown: 12, [privateText]: 99 }, attention: [{ claim: privateText }] },
    event_triage: { deferred: true, reason: "requests" },
  });
  assert.deepEqual(data.claim_freshness, { checked_claims: 52, duration_ms: 284, skipped: true, reason: "unchanged",
    counts: { fresh: 32, stale: 8, unknown: 12 } });
  assert.deepEqual(data.event_triage, { deferred: true, reason: "requests" });
  assert.deepEqual(data.failures, {});
  assert.equal(receipt({ claim_freshness: { error: "too many SQL variables " + privateText } }).failures.claim_freshness, "sql-variable-limit");
});
