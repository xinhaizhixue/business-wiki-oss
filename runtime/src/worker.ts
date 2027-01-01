import { AgentBudgetExhausted, withAgentBudget } from "./agent-budget.js";
import { AgentProvidersCoolingDown, providersCoolingDown } from "./agent.js";
import { assertLocalInstance } from "./local-instance.js";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import type { BusinessWikiConfig, QueueRow } from "./contracts.js";
import { runAllConnectors } from "./connectors.js";
import { ExclusiveLease } from "./lease.js";
import { eventBatchReady, Pipeline } from "./pipeline.js";
import { Publisher } from "./publisher.js";
import { importEventSpool, pendingSpoolCount, writeEventRaw } from "./spool.js";
import { hasIndexDemand, indexApplicability } from "./context-index.js";
import { indexRecovery } from "./applicability-schedule.js";
import { buildSearchContext } from "./intelligence.js";
import { replayLearning } from "./learning.js";
import { assessKnowledgeUse } from "./knowledge-outcomes.js";
import { queueCutoff, Store } from "./store.js";
import { pendingSourceCoverage, reconcileSourceCoverage, sourceCoverageReport } from "./source-coverage.js";
import { ensureWakeSignal, redactText, utcNow } from "./util.js";
import { applyPageTierPlan, applyPhysicalStoragePlan, pageTierPlan, physicalStoragePlan } from "./physical-storage.js";
import { maintainGenerationHistory } from "./history-compaction.js";
import { ensureSemanticIndex } from "./semantic.js";
import { Doctor, healthDue } from "./doctor.js";
import { repairKnowledgeNavigation } from "./knowledge-maintenance.js";
import { collectLarkAll, hasLarkCollectors } from "./lark.js";
import { LarkSharing } from "./lark-sharing.js";
import { eventTriageContract, triageQueuedEvents } from "./event-triage.js";
import { eventCompileBatchLimit } from "./event-coverage.js";
import { discoverReferencedSources, reconcileRoots, watchRepositories } from "./workspace-observer.js";
import { refreshClaimFreshness } from "./freshness.js";
import { activeUpdateIntent, isUpdatePreempted, throwIfUpdateRequested } from "./update-intent.js";

type JsonObject = Record<string, unknown>;

const INGESTION_RESERVE_SECONDS = 1200;
const INGESTION_RESERVE_CALLS = 8;

function deferralReason(error: unknown) {
  if (error instanceof AgentBudgetExhausted) return error.reason;
  if (error instanceof AgentProvidersCoolingDown) return "provider-cooldown";
  return undefined;
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export { eventCompileBatchLimit } from "./event-coverage.js";

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export class WorkerBusy extends Error {
  constructor(message = "another wiki worker is active") {
    super(message);
    this.name = "WorkerBusy";
  }
}

export class Worker {
  readonly config: BusinessWikiConfig;
  readonly store: Store;
  readonly pipeline: Pipeline;
  readonly publisher: Publisher;
  readonly doctor: Doctor;

  constructor(config: BusinessWikiConfig, store: Store, pipeline?: Pipeline) {
    this.config = config;
    this.store = store;
    this.pipeline = pipeline ?? new Pipeline(config, store);
    this.publisher = this.pipeline.publisher;
    this.doctor = new Doctor(config, store, this.pipeline.runner);
  }

  async runOnce(options: { force?: boolean; runHealth?: boolean } = {}): Promise<Record<string, unknown>> {
    assertLocalInstance(this.config._brain_home);
    const update = activeUpdateIntent();
    if (update) {
      return {
        runtime: "typescript",
        skipped: true,
        reason: "update-in-progress",
        update_pid: update.pid,
      };
    }
    const force = options.force ?? false;
    const runHealth = options.runHealth ?? true;
    const lease = new ExclusiveLease(join(this.config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
    try {
      return await lease.run(async () => {
        const worker = object(this.config.worker);
        const maxSeconds = Math.max(1,Number(worker.max_run_seconds ?? 7200) || 7200);
        const cap = Number(worker.max_agent_calls_per_run ?? 96);
        const maxCalls = Number.isSafeInteger(cap) && cap >= 0 ? cap : 96;
        return withAgentBudget(Date.now()+maxSeconds*1000,maxCalls,async budget=>{
          const result = await this.runLocked(force, runHealth, budget.deadline, maxSeconds, maxCalls);
          return {...result,agent_budget:{calls:budget.calls,max_calls:maxCalls,max_seconds:maxSeconds}};
        });
      });
    } catch (error) {
      if (isUpdatePreempted(error)) {
        return {
          runtime: "typescript",
          skipped: true,
          reason: "update-preempted",
          update_pid: error.updatePid,
        };
      }
      if (error instanceof Error && error.message.startsWith("another Business Wiki Worker")) throw new WorkerBusy();
      throw error;
    }
  }

  private async runLocked(force: boolean, runHealth: boolean, deadline: number, maximumSeconds: number, maximumCalls: number): Promise<Record<string, unknown>> {
    const worker = object(this.config.worker);

    const signal = join(this.config._brain_home, "state", "wakeup.signal");
    unlinkIfPresent(signal);
    throwIfUpdateRequested();
    const spool = importEventSpool(this.config, this.store);
    const results: Record<string, unknown> = {
      runtime: "typescript",
      sources: [],
      events: [],
      health: [],
      timed_out: false,
      event_spool: spool,
    };
    let pointerFailed = false;
    try {
      results.pointer_reconciliation = this.publisher.reconcileCurrentPointer();
    } catch (error) {
      pointerFailed = true;
      results.pointer_reconciliation = {
        changed: false,
        error: redactText(`${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`).slice(0, 2000),
      };
    }
    results.root_reconciliation = reconcileRoots(this.config);
    results.repository_watch = watchRepositories(this.config, this.store);
    try {
      results.source_discovery = await discoverReferencedSources(this.config, this.store);
    } catch (error) {
      results.source_discovery = { enabled: true, inserted: 0, error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
    }
    results.quarantine_schedule = this.store.reconcileQuarantineSchedule();
    results.requeued_quarantined = this.store.requeueDueQuarantined(Number(worker.recheck_release_limit ?? 4));
    results.recovered_orphaned = this.store.recoverOrphanedProcessing();
    results.coverage_backfill = reconcileSourceCoverage(this.store);
    throwIfUpdateRequested();
    results.connectors = await runAllConnectors(this.config, this.store);
    throwIfUpdateRequested();
    const sourceLimit = Math.max(1, Math.trunc(Number(worker.max_sources_per_run ?? 4)) || 4);
    let published = false;
    const ingestionReserve = this.store.readyWorkCount() ? Math.min(INGESTION_RESERVE_SECONDS, Math.ceil(maximumSeconds * 0.35)) : 0;
    let maintenanceDeadline = deadline - ingestionReserve * 1000;
    const calls: Record<string,number> = {};
    const reservedCalls = ingestionReserve ? Math.min(INGESTION_RESERVE_CALLS, Math.ceil(maximumCalls * 0.35)) : 0;
    let available = maximumCalls - reservedCalls;
    results.maintenance_budget = {ingestion_reserved_seconds:ingestionReserve, ingestion_reserved_calls:reservedCalls, calls};
    const service = <T>(name:string, limit:number, action:(budget: { remaining: number })=>Promise<T>, until=maintenanceDeadline) =>
      withAgentBudget(until,Math.min(limit, available),async scope=>{
        try { return await action(scope); } finally { calls[name] = scope.calls; available -= scope.calls; }
      });
    const larkEnabled = hasLarkCollectors(this.config);
    if (larkEnabled) {
      const larkSettings = object(this.config.lark_collector);
      const last = Date.parse(this.store.getState("lark.automatic.last-run") ?? "");
      const due = force || !Number.isFinite(last) || Date.now() - last >= Number(larkSettings.automatic_interval_hours ?? 2) * 3_600_000 || Number(this.store.getState("lark.members.pending") ?? 0) > 0 || new LarkSharing(this.config).policyRevision() > Number(this.store.getState("lark.members.policy-revision") ?? 0);
      if (due) {
        try {
          const slice = Math.max(1, Math.min(900, Math.floor(maximumSeconds / 4)));
          const collected = await service("lark", 8, () => collectLarkAll(this.config, this.store),
            Math.min(maintenanceDeadline, Date.now()+slice*1000));
          results.lark_collector = collected.result;
          if (collected.code !== 75) this.store.setState("lark.automatic.last-run", utcNow());
        } catch (error) {
          if (isUpdatePreempted(error)) throw error;
          results.lark_collector = { status: "error", error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
        }
      } else results.lark_collector = { status: "interval-not-due", last_run: this.store.getState("lark.automatic.last-run") };
      // The collector also reports update preemption as a busy result.
      throwIfUpdateRequested();
    }
    let structural: JsonObject | undefined;
    // A preceding stage can open a provider circuit. Leave the next
    // scan and its page receipts untouched until an adapter can run.
    const canReview = () => !providersCoolingDown(this.config);
    if (runHealth && Date.now() + 30_000 < maintenanceDeadline && canReview()) {
      try {
        results.knowledge_value = await service("value",2,()=>assessKnowledgeUse(this.store, { runner: this.pipeline.runner }));
      } catch (error) {
        if (isUpdatePreempted(error)) throw error;
        const message = redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000);
        this.store.setState("knowledge-value.last-error", message);
        results.knowledge_value = { assessed: 0, error: message };
      }
    }
    const retrieval = object(this.config.retrieval);
    const indexBatch = Number(retrieval.applicability_backfill_batch ?? 3);
    let indexedAt = Date.parse(this.store.getState("context-index.last-run") ?? "");
    const interval = Number(retrieval.applicability_backfill_interval_hours ?? 1) * 3_600_000;
    const scanDue = () => !Number.isFinite(indexedAt) || Date.now() - indexedAt >= interval;
    const indexWindow = runHealth && indexBatch > 0 && Date.now() + 30_000 < maintenanceDeadline;
    const indexing = indexWindow && canReview();
    const indexDue = scanDue();
    const newDemand = indexing && (!Number.isFinite(indexedAt) || Date.now() - indexedAt >= 60_000) &&
      hasIndexDemand(this.store, Number.isFinite(indexedAt) ? indexedAt : 0);
    const recovery = indexing && available >= 2 && !indexDue && !newDemand
      ? indexRecovery(this.store, indexedAt, interval) : undefined;
    // Reserve one bounded background batch before ingestion consumes the run.
    // Queries only record demand; no foreground lookup invokes a model.
    const indexRequested = indexing && (indexDue || newDemand || recovery !== undefined);
    const busy = indexRequested && (this.store.readyWorkCount() > 0 || pendingSpoolCount(this.config) > 0);
    // Recovery has its own clock, even when it completes successfully.
    const runIndex = indexRequested && !(recovery?.split && busy);
    if (runIndex) {
      const started = utcNow();
      try {
        await service("applicability", recovery?.split ? 2 : 5, async budget => {
          const runner = this.pipeline.runner;
          const allowance = budget.remaining;
          const first = await indexApplicability(this.store, {
            limit: indexBatch, busy, runner, reportFailure: true, ...(recovery ? { pages: [recovery.slug] } : {}),
          });
          // An interrupted scan or a login failure before extraction leaves
          // the first turn due. A completed batch keeps its normal interval.
          if (first.reason !== "authorization-required") {
            this.store.setState(recovery ? "context-index.last-recovery" : "context-index.last-run", started);
            if (!recovery) indexedAt = Date.parse(started);
          }
          results.context_index = first;
          published ||= Boolean(first.published);
          // A spare page slot is not a spare extraction and review. A
          // routine scan can top up a cheap continuation, but only fresh
          // demand or an explicit run warrants two full independent groups.
          const held = first.deferred[0];
          if (first.error || recovery || busy || indexBatch < 2 || first.attempted !== 1 || !first.remaining ||
              (!newDemand && !force && allowance - budget.remaining >= 2) ||
              (!first.indexed && !(held?.retry_in_seconds &&
                ["needs-evidence", "conflict", "review-not-accepted", "review-concern"].includes(held.reason))) ||
              budget.remaining < 2 || Date.now() + 30_000 >= maintenanceDeadline ||
              this.store.readyWorkCount() || pendingSpoolCount(this.config)) return;
          throwIfUpdateRequested();
          const next = await indexApplicability(this.store, { limit: Math.min(2, indexBatch - 1), runner, reportFailure: true });
          if (!next.attempted) return;
          published ||= Boolean(next.published);
          results.context_index = {
            attempted: 1 + next.attempted, indexed: first.indexed + next.indexed, remaining: next.remaining,
            batch_limit: Math.max(first.batch_limit, 1 + next.attempted), published: Boolean(first.published || next.published),
            deferred: [...first.deferred, ...next.deferred], groups: [first, next],
            ...(next.error ? { error: next.error, reason: next.reason } : {}),
          };
        });
      } catch (error) {
        if (isUpdatePreempted(error)) throw error;
        results.context_index = { indexed: 0, ...object(results.context_index), error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
      }
      object(results.context_index).calls = calls.applicability;
    }
    const eventLimit = Math.max(1, Math.trunc(Number(worker.max_events_per_run ?? 20)) || 20);
    let sourceItems = 0, eventItems = 0;
    // Only the first batch of each kind can restore a single retry's original
    // order, after it has waited a full ingestion reserve past its deadline.
    const rejoinBefore = (items: number) => items ? undefined : queueCutoff(Date.now() - INGESTION_RESERVE_SECONDS * 1000);
    let earlySources = 0, earlyEvents = 0;
    let earlyDeferred = false;
    const ordinaryTurn = "worker.source-after-maintenance";
    const ordinaryEventTurn = "worker.event-after-maintenance";
    const processEvents = async (reservedUntil?: string) => {
      if (eventItems >= eventLimit || Date.now() >= deadline ||
          (!reservedUntil && !eventBatchReady(this.config, this.store, force))) return false;
      let protocol = null;
      if (reservedUntil && this.store.getState("event-triage.enabled") === "1") {
        // Leave missing or unreadable resources to the regular triage
        // step, which reports the failure without interrupting audits.
        try { protocol = eventTriageContract(this.store).protocol; }
        catch { return false; }
      }
      const rows = reservedUntil
        ? this.store.claimOverdueEvent(reservedUntil, protocol)
        : this.store.claimEvents(Math.min(eventCompileBatchLimit(this.config), eventLimit - eventItems), rejoinBefore(eventItems));
      if (!rows.length) return false;
      for (const row of rows) writeEventRaw(this.config, {
        id: row.id, event_type: String(row.event_type ?? ""), session_id: row.session_id == null ? null : String(row.session_id),
        cwd: String(row.cwd ?? this.config._workspace_root), payload: JSON.parse(String(row.payload_json ?? "{}")) as Record<string, unknown>,
        priority: Number(row.priority ?? 0), created_at: String(row.created_at ?? utcNow()),
      });
      const result = await this.processSafely("events", rows);
      (results.events as JsonObject[]).push(result);
      published ||= Boolean(result.published);
      eventItems += rows.length;
      if (reservedUntil) {
        earlyEvents = rows.length;
        earlyDeferred = Boolean(result.deferred);
        if (earlyDeferred) this.store.setState(ordinaryEventTurn, "1");
      } else if (!earlyEvents && this.store.getState(ordinaryEventTurn) === "1") {
        this.store.setState(ordinaryEventTurn, "0");
      }
      return true;
    };
    const processSources = async (availableBy?: string) => {
      if (sourceItems >= sourceLimit) return false;
      throwIfUpdateRequested();
      // Keep every other claim FIFO. When both kinds of expedited work
      // are present, alternate a correction with a coverage retry.
      const turn = this.store.getState("worker.source-coverage-turn") ?? "priority";
      const priority = !turn.startsWith("regular");
      const preferred = priority ? pendingSourceCoverage(this.store).filter(item => item.status === "queued").map(item => item.source_id) : [];
      const expedite = priority && (turn !== "coverage" || !preferred.length);
      const rows = this.store.claimSources(Math.min(2, sourceLimit - sourceItems), {
        preferredIds: preferred, availableBy, expedite, rejoinBefore: rejoinBefore(sourceItems),
      });
      if (!rows.length) return false;
      const next = priority ? (expedite && rows[0]?.kind === "correction" ? "regular-before-coverage" : "regular")
        : (turn === "regular-before-coverage" ? "coverage" : "priority");
      this.store.setState("worker.source-coverage-turn", next);
      const result = await this.processSafely("sources", rows);
      (results.sources as JsonObject[]).push(result);
      published ||= Boolean(result.published);
      sourceItems += rows.length;
      if (availableBy) {
        earlySources = rows.length;
        earlyDeferred = Boolean(result.deferred);
        // A larger compile must get a turn with the full remaining run budget.
        if (earlyDeferred) this.store.setState(ordinaryTurn, "1");
      } else if (!earlySources && this.store.getState(ordinaryTurn) === "1") {
        this.store.setState(ordinaryTurn, "0");
      }
      return true;
    };
    const waitingAudits: ("semantic" | "deep")[] = [];
    if (runHealth && !results.timed_out && Date.now() < maintenanceDeadline) {
      let structuralHealthy = this.store.latestHealth("structural")?.status === "healthy";
      const semanticDue = healthDue(this.config, this.store, "semantic", force);
      const deepDue = healthDue(this.config, this.store, "deep", force);
      if (published || pointerFailed || healthDue(this.config, this.store, "structural", force) || (structuralHealthy && (semanticDue || deepDue))) {
        try {
          const report = structural = this.doctor.structural(true);
          (results.health as Array<Record<string, unknown>>).push(report);
          structuralHealthy = report.status === "healthy";
        } catch (error) {
          if (isUpdatePreempted(error)) throw error;
          const report = {
            kind: "structural",
            status: "error",
            generation_id: this.store.getState("current_generation"),
            error: redactText(`${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`).slice(0, 2000),
          };
          this.store.recordHealth("structural", "error", report, this.store.getState("current_generation"), utcNow());
          (results.health as Array<Record<string, unknown>>).push(report);
          structuralHealthy = false;
        }
      }
      // Move at most one first-round slot ahead of these audits. An
      // eligible event batch still prevents a source from jumping the queue.
      if (structuralHealthy && (semanticDue || deepDue) &&
          ingestionReserve === INGESTION_RESERVE_SECONDS && reservedCalls === INGESTION_RESERVE_CALLS &&
          Date.now() + 30_000 < maintenanceDeadline && canReview()) {
        const eventsReady = eventBatchReady(this.config, this.store, force);
        const start = Date.now();
        const slice = ingestionReserve * 1000;
        await withAgentBudget(start + slice, reservedCalls, async scope => {
          if (this.store.getState(eventsReady ? ordinaryEventTurn : ordinaryTurn) === "1") return;
          const cutoff = queueCutoff(start - slice);
          if (eventsReady) {
            if (await processEvents(cutoff)) calls.early_events = scope.calls;
          } else {
            await processSources(cutoff);
            calls.early_sources = scope.calls;
          }
        });
        // Move only the consumed part of the reserve. The parent budget
        // still charges every request and enforces the original deadline.
        maintenanceDeadline += Math.min(slice, Math.max(0, Date.now() - start));
        throwIfUpdateRequested();
      }
      for (const [kind,due] of [["semantic",semanticDue],["deep",deepDue]] as const) {
        if (structuralHealthy && !due) waitingAudits.push(kind);
        if (!structuralHealthy || !due || Date.now() >= maintenanceDeadline || !canReview()) continue;
        try {
          if (!structural || structural.generation_id !== this.store.getState("current_generation")) structural = this.doctor.structural(true);
          if (structural.status !== "healthy") {
            (results.health as JsonObject[]).push(structural);
            break;
          }
          const report = await service(kind,6,()=>this.doctor.semantic(kind==="deep",structural));
          (results.health as JsonObject[]).push(report);
          published ||= Boolean(object(report.published).published);
        } catch (error) {
          if (isUpdatePreempted(error)) throw error;
          const report = { kind, status: "error", error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 2000) };
          let saved: JsonObject = {};
          try { saved = object(JSON.parse(String(this.store.latestHealth(kind)?.report_json ?? "{}"))); } catch {}
          if (saved.error !== report.error) this.store.recordHealth(kind, "error", report, this.store.getState("current_generation"), utcNow());
          (results.health as JsonObject[]).push(saved.error === report.error ? saved : report);
          // The failed batch may become due again during a long ingestion run.
          waitingAudits.push(kind);
        }
      }
    }
    // A long review may have spanned several new hook events. Give them
    // one chance at this run's ingestion budget, without retrying bad files.
    if (!results.timed_out && !spool.errors.length && Date.now() < deadline && pendingSpoolCount(this.config)) {
      throwIfUpdateRequested();
      importEventSpool(this.config, this.store, spool);
    }
    // Explicit maintenance opt-in reuses this Worker and lease. Foreground
    // queries, package installation and init never enable or run this step.
    if (!results.timed_out && this.store.getState("event-triage.enabled") === "1" && Date.now() + 30_000 < maintenanceDeadline) {
      try {
        const configured = Number(worker.max_triage_events_per_run ?? 256);
        const limit = Number.isFinite(configured) ? Math.max(1, Math.min(1000, Math.trunc(configured))) : 256;
        // One classification, one independent review and at most one repair
        // between them. The run limit and reserved ingestion calls still apply.
        results.event_triage = await service("triage", 3, () =>
          triageQueuedEvents(this.store, { run: true, apply: true, limit, runner: this.pipeline.runner }));
      } catch (error) {
        if (isUpdatePreempted(error)) throw error;
        const reason = deferralReason(error);
        results.event_triage = reason ? { deferred: true, reason }
          : { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
      }
    }
    if (Date.now() >= deadline) { results.timed_out = true; results.stop_reason = "max_run_seconds"; }
    const requestedRounds = Number(worker.max_ingestion_rounds_per_run ?? 4);
    const roundLimit = Number.isFinite(requestedRounds) ? Math.max(1, Math.min(1000, Math.trunc(requestedRounds))) : 4;
    let rounds = 0;
    // Finish a source/event round before yielding to newly due maintenance.
    // The usual pending-work signal wakes the next turn with fresh budgets.
    const maintenanceDue = () =>
      waitingAudits.some(kind => healthDue(this.config, this.store, kind)) ||
      (indexWindow && (scanDue() ||
        (!runIndex && indexRecovery(this.store, indexedAt, interval)?.split === false)));
    while (!results.timed_out && rounds < roundLimit && Date.now() < deadline) {
      if (rounds && runHealth && !force && this.store.readyWorkCount() && canReview() && maintenanceDue()) {
        results.stop_reason = "maintenance-due";
        break;
      }
      let progressed = (rounds === 0 && earlySources > 0) || await processSources();
      throwIfUpdateRequested();
      progressed = (rounds === 0 && earlyEvents > 0) || await processEvents() || progressed;
      rounds++;
      if (!progressed) break;
    }
    results.ingestion_scheduling = { rounds, round_limit: roundLimit, evidence_chars_per_batch: Number(worker.max_compile_evidence_chars ?? 50_000),
      source_coverage_lane: true, mode: "alternating-source-event", early_sources: earlySources,
      ...(earlyEvents ? { early_events: earlyEvents } : {}), early_deferred: earlyDeferred };
    results.queue_progress = { source_items: sourceItems, event_items: eventItems, source_limit: sourceLimit, event_limit: eventLimit };
    if (Date.now() >= deadline) { results.timed_out = true; results.stop_reason = "max_run_seconds"; }
    if (published && Date.now() + 5000 < deadline) {
      try {
        const offset = Number(this.store.getState("learning.offset")) || 0;
        const { groups, checked, verified } = replayLearning(this.store, new Date(Date.now() - 30 * 86_400_000).toISOString(), buildSearchContext, 4, offset);
        results.learning = { groups, checked, verified };
        if (groups) this.store.setState("learning.offset", String((offset + 1) % groups));
      } catch (error) { results.learning = { error: redactText(String(error)).slice(0, 500) }; }
    }
    if (published && !results.timed_out && this.store.getState("knowledge-maintenance.navigation-enabled") === "1") {
      try { results.knowledge_navigation = await repairKnowledgeNavigation(this.store); }
      catch (error) { results.knowledge_navigation = { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) }; }
    }
    if (published && runHealth && !results.timed_out && structural?.generation_id !== this.store.getState("current_generation")) {
      try { (results.health as Array<Record<string, unknown>>).push(this.doctor.structural(true)); }
      catch (error) {
        if (isUpdatePreempted(error)) throw error;
        const report = { kind: "structural", status: "error", error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 2000) };
        this.store.recordHealth("structural", "error", report, this.store.getState("current_generation"), utcNow());
        (results.health as Array<Record<string, unknown>>).push(report);
      }
    }
    if (published && !results.timed_out) {
      try {
        results.generation_history = maintainGenerationHistory(this.config, this.store);
      } catch (error) {
        results.generation_history = { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
      }
    }
    throwIfUpdateRequested();
    if (!results.timed_out) {
      try {
        const started = Date.now();
        const check = refreshClaimFreshness(this.config, this.store);
        results.claim_freshness = { ...check, duration_ms: Date.now() - started };
      } catch (error) {
        results.claim_freshness = { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
      }
      try {
        results.semantic_index = ensureSemanticIndex(this.store);
      } catch (error) {
        results.semantic_index = { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
      }
      const storage = object(this.config.storage);
      if (storage.auto_tiering !== false) {
        const last = Date.parse(this.store.getState("storage-tiering.last-run") ?? "");
        const due = force || !Number.isFinite(last) || Date.now() - last >= Number(storage.tier_interval_hours ?? 24) * 3_600_000;
        if (due) {
          try {
            const warm = Number(storage.warm_after_days ?? 30);
            const cold = Number(storage.cold_after_days ?? 120);
            const tierPlan = pageTierPlan(this.store, warm, cold);
            const tierResult = applyPageTierPlan(this.store, tierPlan);
            const archiveResult = storage.physical_archive === true
              ? await applyPhysicalStoragePlan(this.config, this.store, physicalStoragePlan(this.config, this.store, cold))
              : { applied: false, reason: "physical archive disabled" };
            const historyResult = maintainGenerationHistory(this.config, this.store, { incrementalVacuum: true });
            results.storage_tiers = { enabled: true, plan: tierPlan, ...tierResult, physical_archive: archiveResult, generation_history: historyResult };
            this.store.setState("storage-tiering.last-run", utcNow());
          } catch (error) {
            results.storage_tiers = { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 1000) };
          }
        } else results.storage_tiers = { enabled: true, applied: false, reason: "interval-not-due" };
      }
    }
    const queue = this.store.queueCounts();
    const databasePending = this.store.readyWorkCount();
    const spoolPending = pendingSpoolCount(this.config);
    results.queue = queue;
    results.source_coverage = sourceCoverageReport(this.store);
    results.spool_pending = spoolPending;
    results.pending = databasePending + spoolPending;
    if (Number(results.pending) === 0) {
      unlinkIfPresent(signal);
      const late = pendingSpoolCount(this.config);
      if (late > 0) {
        ensureWakeSignal(this.config._brain_home, "late-event-spool");
        results.spool_pending = late;
        results.pending = late;
      }
    } else ensureWakeSignal(this.config._brain_home, "worker-pending");
    return results;
  }

  private async processSafely(table: "sources" | "events", rows: QueueRow[]): Promise<Record<string, unknown>> {
    try {
      return await this.pipeline.processItems(table, rows);
    } catch (error) {
      if (isUpdatePreempted(error)) throw error;
      const reason = deferralReason(error);
      if (reason) return { processed: 0, deferred: rows.length, published: false, reason };
      return {
        processed: rows.length,
        published: false,
        failed: true,
        error: `${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4000),
      };
    }
  }
}
