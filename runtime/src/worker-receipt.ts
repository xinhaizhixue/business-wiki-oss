import { providerFailureBreakdown, providerFailureCategory } from "./retry-policy.js";
import { sha256 } from "./util.js";
import { VERSION } from "./version.js";

type Row = Record<string, unknown>;
const row = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const id = (value: unknown) => typeof value === "string" && value ? sha256(value).slice(0, 32) : undefined;

// Scheduler logs may live outside the library. Copy only counters, documented
// codes and opaque correlation keys. Never serialize raw model or evidence text.
const codes = new Set([
  "structural", "semantic", "deep", "healthy", "partial", "unhealthy", "error", "ok", "skipped",
  "busy", "degraded", "authorization-required", "worker-deadline", "worker-requests", "index-unavailable",
  "disabled", "unavailable", "not-configured", "interval-not-due", "worker-busy", "collector-busy",
  "update-preempted", "update-in-progress", "maintenance-due", "max_run_seconds", "deadline", "requests", "provider-cooldown",
  "diagnosis", "review", "adjudication", "segmented-review", "budget", "run-budget",
  "reviewed", "in-progress", "snapshot-changed", "segment-preflight-failed", "isolated-single-page",
  "needs-evidence", "review-concern", "invalid-audit-output", "review-unavailable", "unit-over-budget",
  "coherence-over-budget", "missing-cited-evidence", "candidate-exceeds-prompt-budget", "needs-split",
  "retry-pending", "index-current", "review-needs-split", "review-not-accepted", "validation-rejected",
  "conflict", "needs-input", "awaiting-session-evidence", "no-new-linked-evidence", "no-change", "noop", "provisional", "publish", "disputed", "quarantine",
]);
function code(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (value === "repository and generation fingerprint unchanged") return "unchanged";
  return typeof value === "string" && codes.has(value) ? value : "other";
}

function errorKind(value: unknown): string | undefined {
  if (!value) return undefined;
  if (value instanceof Error && value.name === "ValidationError") return "invalid-output";
  const message = typeof value === "string" ? value : value instanceof Error ? value.message : "";
  if (/^(?:AgentInvocationFailure: )?all configured Agent providers failed for role /.test(message)) {
    const categories = new Set(providerFailureBreakdown(message).map(item => item.category));
    if (categories.size === 1) return [...categories][0];
  }
  if (message.includes("too many SQL variables")) return "sql-variable-limit";
  if (/Background work deferred by (requests|deadline) budget/.test(message)) return "run-budget";
  if (message.includes("one bounded Wiki page exceeds semantic health input budget")) return "oversize-page";
  if (message.includes("Agent input exceeds its deterministic budget including the output contract")) return "input-budget";
  if (/duplicate-title|broken-link|missing-evidence/.test(message)) return "structural-validation";
  if (/possible secret or personal identifier/i.test(message)) return "sensitive-content";
  return providerFailureCategory(message);
}

function counters(input: unknown, keys: string): Row {
  const source = row(input);
  const result: Row = {};
  for (const key of keys.split(" ")) {
    const v = source[key];
    if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) result[key] = v;
  }
  return result;
}

function state(input: unknown, fields: string) {
  const data = row(input);
  return { ...counters(data, fields), status: code(data.status), reason: code(data.reason), error: errorKind(data.error) };
}

function increment(counts: Record<string, number>, key: string | undefined) {
  if (key) counts[key] = (counts[key] ?? 0) + 1;
}

function batches(input: unknown) {
  const items = list(input);
  const errors: Record<string, number> = {};
  const reasons: Record<string, number> = {};
  let published = 0, failed = 0, deferred = 0;
  for (const item of items) {
    const batch = row(item);
    if (batch.published === true) published++;
    if (batch.error || batch.failed === true) {
      failed++;
      increment(errors, errorKind(batch.error) ?? "other");
    }
    if (typeof batch.deferred === "number") deferred += batch.deferred;
    if (batch.reason != null) increment(reasons, code(batch.reason));
  }
  return { batches: items.length, published, failed, deferred, errors, reasons };
}

function audit(input: unknown) {
  const entry = row(input);
  const coverage = row(entry.coverage);
  const backlog = row(entry.backlog);
  const segment = row(entry.segment);
  const oldest = backlog.oldest_at;
  const slugs = list(coverage.audited_slugs);
  const attempted = list(coverage.attempted_slugs);
  const issues = list(entry.issues);
  const budget = row(entry.input_budget);
  const split = list(entry.budget_adjustments).map(row).find(item => item.reason === "review-needs-split");
  const sizes = "shared_fields shared_verified_claims original_chars original_tokens input_chars estimated_tokens";
  return {
    kind: code(entry.kind), phase: code(entry.phase), decision: code(entry.decision),
    ...counters(budget, "observation_chars_saved"),
    ...(budget.review ? { review: counters(budget.review, sizes) } : {}),
    ...(budget.adjudication ? { adjudication: counters(budget.adjudication, sizes) } : {}),
    ...(split ? { split: { stage: code(split.stage), reason: code(split.reason), ...counters(split, "actual_chars estimated_tokens") } } : {}),
    ...state(entry, "retry_after_seconds"),
    generation_key: id(entry.generation_id),
    issues: issues.length,
    error_count: issues.filter(issue => row(issue).severity === "error").length,
    published: counters(entry.published, "published"),
    coverage: {
      ...counters(coverage, "total_pages start_offset next_offset remaining_pages attempted_pages audited_pages pending_pages scan_complete sweep_complete segmented"),
      // The doctor limits each audit batch to 24 pages.
      audited_keys: slugs.slice(0, 24).map(id),
      attempted_keys: attempted.slice(0, 24).map(id),
      keys_omitted: Math.max(0, slugs.length - 24) + Math.max(0, attempted.length - 24),
    },
    backlog: {
      ...counters(backlog, "pending ready cooling waiting_for_evidence oldest_wait_seconds"),
      oldest_at: typeof oldest === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(oldest) ? oldest : undefined,
    },
    segment: entry.segment ? {
      ...state(segment, "attempts completed awaiting_evidence total complete retry_in_seconds input_chars estimated_tokens"),
      page_key: id(segment.slug), segment_key: id(segment.segment),
    } : undefined,
  };
}

const queueFields = ["sources", "events"].flatMap(table =>
  ["queued", "processing", "done", "quarantined", "skipped", "discarded"].map(status => table + "." + status)
).join(" ");

function indexSummary(input: unknown) {
  const reasons: Record<string, number> = {};
  for (const item of list(row(input).deferred)) increment(reasons, code(row(item).reason) ?? "other");
  return { ...state(input, "attempted indexed remaining published batch_limit calls"), deferred_reasons: reasons };
}

/** An opt-in projection after runOnce. Does not change the work or the store. */
export function workerReceipt(result: Row) {
  const header = { receipt: "worker-v1", version: VERSION, ...state(result, "remote skipped timed_out") };
  if (result.skipped || result.status === "error") return header;
  // Keep old receipts readable without attributing a delivery to local work.
  if (result.remote) return { ...header, delivery: state(result.delivery, "pending paused unreadable ready failed attempted sent") };
  const health = list(result.health);
  const connectors = list(result.connectors);
  const failures: Record<string, string> = {};
  for (const name of ["pointer_reconciliation", "root_reconciliation", "source_discovery", "knowledge_value", "learning",
    "event_triage", "knowledge_navigation", "generation_history", "claim_freshness", "semantic_index"]) {
    const kind = errorKind(row(result[name]).error);
    if (kind) failures[name] = kind;
  }
  return {
    ...header, failures, stop_reason: code(result.stop_reason),
    ...counters(result, "pending spool_pending recovered_orphaned requeued_quarantined coverage_backfill"),
    claim_freshness: result.claim_freshness ? {
      ...state(result.claim_freshness, "checked_claims duration_ms retry skipped"),
      counts: counters(row(result.claim_freshness).counts, "fresh stale unknown"),
    } : undefined,
    event_triage: result.event_triage ? state(result.event_triage, "deferred") : undefined,
    agent_budget: counters(result.agent_budget, "calls max_calls max_seconds"),
    queue: counters(result.queue, queueFields),
    queue_progress: counters(result.queue_progress, "source_items event_items source_limit event_limit"),
    ingestion_scheduling: counters(result.ingestion_scheduling, "rounds round_limit early_sources early_events early_deferred"),
    ingestion: { sources: batches(result.sources), events: batches(result.events) },
    // At most two semantic/deep checks plus structural checks before and after publication.
    health: health.slice(0, 8).map(audit),
    health_omitted: Math.max(0, health.length - 8),
    learning: result.learning ? counters(result.learning, "groups checked verified") : undefined,
    knowledge_value: result.knowledge_value ? state(result.knowledge_value, "assessed rejected unavailable_transcripts") : undefined,
    context_index: result.context_index ? indexSummary(result.context_index) : undefined,
    lark_collector: result.lark_collector ? state(result.lark_collector, "new_sources connected_accounts accounts_remaining progress_made retry alert_required") : undefined,
    connectors: { runs: connectors.length, errors: connectors.reduce<number>((n, c) => n + list(row(c).errors).length, 0) },
    source_coverage: counters(result.source_coverage, "tracked complete eligible_untracked pending"),
    storage_tiers: result.storage_tiers ? state(result.storage_tiers, "enabled applied changed evidence_deleted") : undefined,
  };
}
