import { readFileSync } from "node:fs";
import { join } from "node:path";
import { structuralHealth } from "./structural-health.js";
import { auditIssues, issueCounts, pageAudit } from "./audit-scope.js";
import { auditTurn, ordinaryTurn, readAuditCursor } from "./audit-queue.js";
import { AgentBudgetExhausted, requireAgentCalls } from "./agent-budget.js";
import { backlog, deferPage, progressData, progressSummary, readyForReview, resolvePage } from "./maintenance-progress.js";
import { citationWindow, passageExcerpt } from "./review-citations.js";
import { eventPackingLimit } from "./event-passages.js";
import { references, reviewSegments } from "./segment-review.js";
import { AgentInvocationFailure, AgentRunner, invalidAgentOutput } from "./agent.js";
import { auditReviewPrompt } from "./audit-prompt.js";
import { AgentInputBudgetExceeded, agentInputPrompt } from "./agent-output.js";
import { aliasCompilerPrompt, runWithEvidenceAliases } from "./evidence-aliases.js";
import type { BusinessWikiConfig, ProposalReview, WikiPage, WikiProposal } from "./contracts.js";
import { bindRepositoryEvidence, normalizeProposal, preserveVerifiedClaims, reviewReader } from "./normalization.js";
import { Pipeline } from "./pipeline.js";
import { Publisher } from "./publisher.js";
import { Store } from "./store.js";
import { estimatedTokenCount, redactText, sha256, stableJson, utcNow } from "./util.js";
import { reviewObjection, validateProposal, ValidationError } from "./validation.js";
import { isUpdatePreempted } from "./update-intent.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

// Keep the smaller batch until the cursor clears the group that overflowed.
// Retain the original cursor key so in-progress sweeps survive upgrades.
function splitBoundary(end: unknown, after: string, complete = false): string | undefined {
  return !complete && typeof end === "string" && after.localeCompare(end) < 0 ? end : undefined;
}

const auditRetrySeconds = 300;

// The unprocessed part of a split lives in the sweep cursor. Its final page
// may since have disappeared or moved to the independent review queue.
function splitDue(store: Store, kind: "semantic" | "deep", elapsed: number): boolean {
  if (elapsed < auditRetrySeconds * 1000) return false;
  const sweep = readAuditCursor(store, kind);
  if (sweep.scan_complete === true) return false;
  const after = String(sweep.after_slug ?? "");
  const end = splitBoundary(sweep.single_until, after);
  const outer = splitBoundary(sweep.retry_through_slug, after);
  if (!end && !outer) return false;
  const db = store.connect();
  try {
    return Boolean(db.prepare(`SELECT 1 FROM pages p WHERE p.slug IN (?, ?) AND NOT EXISTS (
      SELECT 1 FROM maintenance_progress WHERE kind=? AND slug=p.slug)`).get(end ?? null, outer ?? null, kind));
  } finally { store.release(db); }
}

function interruptedCoverage(batch: JsonObject, isolated = false): JsonObject {
  const at = batch.start_offset, total = batch.total_pages;
  // Selecting the last batch does not advance the cursor if it must be retried.
  const retry = !isolated && typeof at === "number" && typeof total === "number"
    ? { scan_complete: false, next_offset: at, remaining_pages: Math.max(0, total - at) }
    : {};
  return {
    ...batch, ...retry, attempted_pages: batch.audited_pages ?? 0, attempted_slugs: batch.audited_slugs ?? [],
    audited_pages: 0, audited_slugs: [], sweep_complete: false,
  };
}

function prompt(config: BusinessWikiConfig, role: string, packet: JsonObject): string {
  return `${readFileSync(join(config._brain_home, "prompts", `${role}.md`), "utf8")}\n\n<workspace_packet>\n${JSON.stringify(packet)}\n</workspace_packet>`;
}

function auditPage(page: WikiPage): JsonObject {
  return {
    slug: page.slug,
    page_type: page.page_type,
    title: page.title,
    summary: page.summary,
    body: page.body,
    memory_scope: page.memory_scope,
    retention: page.retention,
    retention_until: page.retention_until,
    validity_scope: page.validity_scope,
    applicability: page.applicability ?? null,
    status: page.status,
    confidence: page.confidence,
    tags: page.tags,
    links: page.links,
    body_truncated: false,
    claims: page.claims,
    sources: page.sources,
    content_hash: page.content_hash,
    updated_at: page.updated_at,
  };
}

export function semanticPromptLimits(config: BusinessWikiConfig, deep = false): { chars: number; tokens: number } {
  const health = object(config.health);
  const hardChars = Math.max(20_000, Math.min(Number(health.max_prompt_chars ?? 700_000), 2_000_000));
  const hardTokens = Math.max(5_000, Math.min(Number(health.max_prompt_tokens ?? 150_000), 500_000));
  const targetChars = deep ? Number(health.deep_prompt_chars ?? 144_000) : Number(health.semantic_prompt_chars ?? 96_000);
  const targetTokens = deep ? Number(health.deep_prompt_tokens ?? 36_000) : Number(health.semantic_prompt_tokens ?? 24_000);
  return {
    chars: Math.max(20_000, Math.min(hardChars, targetChars)),
    tokens: Math.max(5_000, Math.min(hardTokens, targetTokens)),
  };
}

export function boundedStructuralAudit(report: JsonObject, slugs: Set<string>): JsonObject {
  const issues = auditIssues(report);
  const counts = issueCounts(issues);
  const relevant = issues.filter(item => item.severity === "error" || slugs.has(String(item.target ?? "")));
  const selected = relevant.slice(0, 24).map(item => ({ ...item, message: String(item.message ?? "").slice(0, 1000) }));
  return { kind: report.kind, status: report.status, generation_id: report.generation_id,
    metrics: report.metrics, issue_counts: counts, total_issues: issues.length,
    issues: selected, omitted_issues: issues.length - selected.length,
    scope: "Full structural counts; issue details are a bounded sample for this audit batch. Omitted issues are not resolved." };
}

export class Doctor {
  readonly config: BusinessWikiConfig;
  readonly store: Store;
  readonly runner: AgentRunner;
  readonly publisher: Publisher;
  private attempt: JsonObject = {};
  private heldLimit = 0;
  // Private page-bound notes must stay out of health reports.
  private interruptedReview: JsonObject = {};
  private budgetAdjustments: JsonObject[] = [];

  constructor(config: BusinessWikiConfig, store: Store, runner?: AgentRunner, readonly fresh = false) {
    this.config = config;
    this.store = store;
    this.runner = runner ?? new AgentRunner(config);
    this.publisher = new Publisher(config, store);
  }

  structural(repair = false): Record<string, unknown> {
    return structuralHealth(this.config, this.store, repair);
  }

  async semantic(deep = false, sameRunStructural?: JsonObject): Promise<Record<string, unknown>> {
    const kind = deep ? "deep" : "semantic";
    const started = utcNow(); this.budgetAdjustments = [];
    const sweep = readAuditCursor(this.store, kind);
    let structural = sameRunStructural;
    for (;;) {
      try {
        // A split invalidates both earlier packets. If the last review raised
        // an objection, leave room to diagnose, review and resolve it again.
        if (this.budgetAdjustments.length && this.attempt.phase === "adjudication") requireAgentCalls(3);
        this.attempt = {};
        this.heldLimit = 0;
        this.interruptedReview = {};
        if (!structural || structural.generation_id !== this.store.getState("current_generation")) structural = this.structural(true);
        return await this.semanticBatch(deep, structural, sweep);
      }
      catch (error) {
        if (isUpdatePreempted(error)) throw error;
        if (error instanceof AgentBudgetExhausted) {
          const original = object(this.attempt.coverage);
          const report = { kind, status:"partial", reason:error.reason, phase:this.attempt.phase,
            coverage:interruptedCoverage(original), budget_adjustments:this.budgetAdjustments,
            retry_after_seconds:120 };
          this.store.recordHealth(kind,report.status,report,this.store.getState("current_generation"),started);
          return report;
        }
        const message = redactText(error instanceof Error ? error.message : String(error)).slice(0, 2000);
        const audited = Number(object(this.attempt.coverage).audited_pages ?? 0);
        const attempts = error instanceof AgentInvocationFailure ? error.attempts : [];
        const overrun = attempts.length > 0 &&
          attempts.every(item => item.category === "output-limit" || item.category === "agent-timeout");
        const exhausted = overrun || attempts.some(item => item.category === "output-limit");
        const inputFailure = exhausted || error instanceof AgentInputBudgetExceeded || invalidAgentOutput(error) || /timed out|input.*budget|prompt.*budget|duplicate normalized|schema|evidence.*match/i.test(message) || error instanceof ValidationError;
        const nextBatch = inputFailure && audited > 1 ? Math.max(1, Math.floor(audited / 2)) : null;
        if (nextBatch) this.store.setState(`health_batch_limit_${kind}`, String(nextBatch));
        if (error instanceof AgentInputBudgetExceeded && nextBatch && this.budgetAdjustments.length < 5) {
          this.budgetAdjustments.push({ stage: error.stage, attempted_pages: audited, next_batch_pages: nextBatch,
            actual_chars: error.actualChars, estimated_tokens: error.actualTokens });
          continue; // No publication or coverage advance happened; retry a smaller complete batch.
        }
        const attempted = object(this.attempt.coverage);
        if (exhausted && nextBatch && Array.isArray(attempted.audited_slugs)) {
          // Splitting the first half again shortens the batch-size restriction.
          // The rest of the original group still qualifies for the same retry.
          const end = String(attempted.audited_slugs.at(-1));
          this.store.setState(`health_sweep_${kind}`, stableJson({ ...sweep, single_until: end,
            retry_through_slug: splitBoundary(sweep.retry_through_slug ?? sweep.single_until, end),
            retry_pair_tokens: overrun && audited === 2 ? object(this.attempt.input_budget).estimated_prompt_tokens : undefined }));
        }
        let isolated = false;
        if (audited === 1 && Array.isArray(attempted.audited_slugs) && (inputFailure || /invalid JSON|not valid JSON/i.test(message))) {
          const failed = this.store.wikiPage(String(attempted.audited_slugs[0]));
          if (failed) {
            deferPage(this.store,kind,failed,"isolated-single-page", {phase:this.attempt.phase,error:message,...this.interruptedReview},120,true);
            this.store.setState(`health_sweep_${kind}`,stableJson({generation_id:attempted.generation_id,
              after_slug:failed.slug,scan_complete:attempted.remaining_pages===0,
              ...this.splitState(kind, sweep, failed.slug, attempted.remaining_pages === 0),
              // The last page could not fit even on its own. A successful
              // recovery page cannot establish that two will fit together.
              split_next_pair: overrun && sweep.single_until === failed.slug && attempted.remaining_pages !== 0 ? true : undefined,
              ...ordinaryTurn(sweep, Number(attempted.pending_pages)>0)}));
            isolated = true;
          }
        }
        const debt = progressSummary(this.store, kind);
        this.store.recordHealth(kind, "error", { kind, status: "error", error: message, ...this.attempt,
          backlog:debt,
          coverage: { ...interruptedCoverage(attempted, isolated), pending_pages: debt.pending },
          budget_adjustments: this.budgetAdjustments,
          next_batch_pages: nextBatch, retry_after_seconds: auditRetrySeconds, runtime: "typescript" }, this.store.getState("current_generation"), started);
        throw error;
      }
    }
  }

  // Commit the other half only when the cursor advances. An isolated
  // failure or a transfer to segmented review also advances the cursor.
  private splitState(kind: string, sweep: JsonObject, after: string, complete: boolean) {
    if (this.heldLimit) this.store.setState(`health_batch_limit_${kind}`, String(this.heldLimit));
    return {
      single_until: splitBoundary(sweep.single_until, after, complete),
      retry_through_slug: splitBoundary(sweep.retry_through_slug, after, complete),
    };
  }

  private async semanticBatch(deep: boolean, structural: JsonObject, sweep: JsonObject): Promise<Record<string, unknown>> {
    const started = utcNow();
    const kind = deep ? "deep" : "semantic";
    const database = this.store.connect();
    let pages: Array<{slug:string;content_hash:string}>;
    try {
      pages = database.prepare("SELECT slug,content_hash FROM pages").all() as Array<{slug:string;content_hash:string}>;
      pages.sort((a,b)=>a.slug.localeCompare(b.slug));
    } finally { database.close(); }
    const outstanding = backlog(this.store,kind);
    const hashes = new Map(pages.map(p=>[p.slug,p.content_hash]));
    for (const [slug,item] of outstanding) {
      if (hashes.has(slug)) continue;
      resolvePage(this.store,kind,item.slug);
      outstanding.delete(slug);
    }
    const stateKey = `health_sweep_${kind}`;
    const generation = this.store.getState("current_generation");
    const turn = auditTurn(sweep, pages, hashes, outstanding);
    const { after, offset, pending, eligible } = turn;
    const limits = semanticPromptLimits(this.config, deep);
    const segment = async (page: WikiPage | null, cursor: string, scanDone: boolean, inputBudget: JsonObject = {}) => {
      const attempted = page ? [page.slug] : [];
      let details = null;
      try {
        details = page ? await reviewSegments(this.store, this.runner, page, kind, {maxChars:limits.chars,maxTokens:limits.tokens},
        Math.min(6,Math.max(1,Number(object(this.config.health).segments_per_run ?? 2) || 2)),
        { structural:pageAudit(structural, page.slug) }) : null;
      } catch (error) {
        if (isUpdatePreempted(error) || !page) throw error;
        const reason = redactText(error instanceof Error ? error.message : String(error)).slice(0,480);
        deferPage(this.store,kind,page,"segment-preflight-failed",{...object(progressData(this.store, kind, page.slug)),error:reason},1800,true);
        details = {slug:page.slug,complete:false,reason:"segment-preflight-failed",error:reason,retry_in_seconds:1800};
      }
      const debt = progressSummary(this.store,kind);
      const done = scanDone && !debt.pending;
      const status = structural.status !== "healthy" ? "unhealthy" : details?.complete && !debt.pending ? "healthy" : "partial";
      const position = cursor ? pages.findIndex(item => item.slug===cursor)+1 : 0;
      const report = { kind, status, generation_id:generation, structural_status:structural.status, decision:"no-change",
        phase:"segmented-review", runtime:"typescript", input_budget:inputBudget, segment:details, backlog:debt,
        budget_adjustments: this.budgetAdjustments,
        retry_after_seconds:details?.retry_in_seconds && scanDone && Number(debt.pending)===1 ? Math.min(1800,details.retry_in_seconds) : auditRetrySeconds,
        coverage:{generation_id:generation,total_pages:pages.length,start_offset:offset,attempted_pages:attempted.length,
          attempted_slugs:attempted, audited_pages:details?.complete ? 1:0,audited_slugs:details?.complete ? attempted : [],
          scan_complete:scanDone,sweep_complete:done,next_offset:done ? 0:position,remaining_pages:Math.max(0,pages.length-position),
          pending_pages:debt.pending, segmented:true } };
      this.store.setState(stateKey, stableJson({ generation_id:generation,after_slug:done?"":cursor,scan_complete:scanDone,
        ...this.splitState(kind, sweep, cursor, scanDone),
        retry_pair_tokens: scanDone ? undefined : sweep.retry_pair_tokens,
        split_next_pair: scanDone ? undefined : sweep.split_next_pair,
        ...(turn.deferred ? turn.deferredState : turn.ordinaryState) }));
      this.store.recordHealth(kind,status,report,generation,started);
      return report;
    };
    if (turn.deferred) {
      return segment(pending ? this.store.wikiPage(pending.slug):null, !eligible.length ? pages.at(-1)?.slug ?? "" : after, !eligible.length);
    }
    const configuredPages = Number(object(this.config.health)[deep ? "deep_batch_pages" : "semantic_batch_pages"] ?? (deep ? 6 : 8));
    const adaptive = Number(this.store.getState(`health_batch_limit_${kind}`) ?? 24);
    const pageLimit = Number.isFinite(configuredPages) ? Math.max(1, Math.min(24, Number.isFinite(adaptive) && adaptive > 0 ? adaptive : 24, Math.trunc(configuredPages))) : 6;
    const selected = eligible.slice(0,pageLimit).map(entry=>this.store.wikiPage(entry.slug)).filter((page):page is WikiPage=>Boolean(page));
    let pageViews: JsonObject[] = [];
    let evidence: JsonObject[] = [];
    let packet: JsonObject = {};
    let coverage: JsonObject = {};
    let inputBudget: JsonObject = {};
    const deferred: JsonObject = {};
    let nextOffset = offset;
    let complete = false;
    for (;;) {
      // A body is indivisible here. Trim impossible batches before loading
      // their sources. A single oversize page goes to the segment planner.
      const bodyChars = selected.reduce((n, p) => n + p.body.length, 0);
      if (bodyChars > limits.chars) {
        if (selected.length > 1) { selected.pop(); continue; }
        const page = selected[0]!;
        const budget = { body_chars: bodyChars, max_chars: limits.chars, max_tokens: limits.tokens };
        deferPage(this.store, kind, page, "segment-planned", { input_budget: budget });
        return segment(page, page.slug, eligible.length === 1, budget);
      }
      pageViews = selected.map(auditPage);
      const refs = selected.flatMap(references);
      const allIds = [...new Set(refs.map(ref => ref.source_id))];
      const sourceIds = allIds.slice(0, 64);
      const records = this.store.evidenceRecords(sourceIds);
      const byId = new Map(records.map(record => [record.id, record]));
      const visible = deep ? 6000 : 3000;
      // A field name still needs the whole record. A precise citation can
      // use its full original interval even when it lies beyond the preview.
      // Different intervals on a record need separate, bound passages.
      const full = new Set<string>();
      const intervals = new Map<string, { start: number; end: number }>();
      const missingPassage = refs.some(ref => {
        const record = byId.get(ref.source_id);
        if (!record) return true;
        const window = citationWindow(record, ref);
        if (!window?.text.trim()) return true;
        if (!window.partial) full.add(record.id);
        else {
          const prior = intervals.get(record.id);
          if (prior && (prior.start !== window.start || prior.end !== window.end) &&
              (prior.end > visible || window.end > visible)) return true;
          intervals.set(record.id, { start: window.start, end: window.end });
        }
        return Boolean(ref.observation_id && !record.observations?.slice(0, 8).some(item => item.id === ref.observation_id));
      });
      const size = (record: typeof records[number]) => {
        const range = intervals.get(record.id);
        if (full.has(record.id)) return record.text.length;
        return range && range.end > visible ? range.end - range.start : Math.min(visible, record.text.length);
      };
      const rawLimit = records.some(record => record.evidence_type === "event") ? eventPackingLimit(limits.chars) : limits.chars;
      const tooLarge = records.reduce((n, record) => n + size(record), 0) > rawLimit;
      evidence = records.map(record => {
        const range = intervals.get(record.id);
        const exact = !tooLarge && !full.has(record.id) && range && range.end > visible ? range : undefined;
        const text = exact ? record.text.slice(exact.start, exact.end)
          : full.has(record.id) && !tooLarge ? record.text : passageExcerpt(record.text, visible);
        return { id: record.id, title: record.title,
          kind: record.kind, evidence_type: record.evidence_type, content_hash: record.content_hash,
          plaintext_authorized: record.plaintext_authorized === true,
          ...(exact ? { metadata: { compilation_window: {
            start_char: exact.start, end_char: exact.end, extracted_chars: record.text.length,
            locator: `chars:${exact.start}-${exact.end}`,
          } } } : {}),
          text, truncated: record.text.length > text.length,
          observations: record.observations?.slice(0, 8), origins: record.origins?.slice(0, 8) };
      });
      nextOffset = selected.length ? pages.findIndex(entry => entry.slug === selected.at(-1)!.slug)+1 : pages.length;
      complete = selected.length === eligible.length;
      if (complete) nextOffset = pages.length;
      coverage = { generation_id: generation, total_pages: pages.length, start_offset: offset,
        audited_pages: selected.length, audited_slugs: selected.map(page => page.slug),
        remaining_pages: Math.max(0, pages.length - nextOffset), scan_complete:complete, pending_pages:outstanding.size, sweep_complete: complete && !outstanding.size,
        next_offset: complete ? 0 : nextOffset, evidence_candidates: allIds.length,
        evidence_included: evidence.length, generation_changed_since_previous_batch: Boolean(sweep.generation_id && sweep.generation_id !== generation),
        meaning: "This batch audits the supplied snapshot. A rotating cursor survives publications; changed pages before it are revisited on the next rotation, not certified by this receipt." };
      packet = { audit_kind: kind, incremental_audit: true, coverage,
        structural_report: boundedStructuralAudit(structural, new Set(selected.map(page => page.slug))),
        repositories: Array.isArray(this.config.roots) ? this.config.roots : [], pages: pageViews, evidence };
      // Charge the real encoded prompt, including instructions, structural details
      // and citation transport. Counting pages alone hid an unbounded report.
      const transport = aliasCompilerPrompt(prompt(this.config, "doctor", packet));
      const encoded = agentInputPrompt(this.config, transport.prompt, "proposal.schema.json");
      const tokens = estimatedTokenCount(encoded);
      inputBudget = { prompt_chars: encoded.length, estimated_prompt_tokens: tokens, max_chars: limits.chars, max_tokens: limits.tokens };
      if (transport.observationCharsSaved) inputBudget.observation_chars_saved = transport.observationCharsSaved;
      this.attempt = { phase:"preflight", coverage, input_budget:inputBudget };
      const incomplete = tooLarge || missingPassage || evidence.length !== allIds.length;
      // Reserve room for a possible repair without leaving a quarter of
      // large prompts unused. Review and adjudication still charge their
      // actual encoded inputs and can split a batch before invoking a model.
      const charsHeld = selected.length > 1 ? Math.min(limits.chars / 4, 12000) : 0;
      const tokensHeld = selected.length > 1 ? Math.min(limits.tokens / 4, 3000) : 0;
      if (!incomplete && encoded.length + charsHeld <= limits.chars && tokens + tokensHeld <= limits.tokens) {
        // A lighter pair can grow into a larger batch. Compare encoded
        // tokens per page so growth cannot bypass the last pair overrun.
        const previous = sweep.retry_pair_tokens;
        const count = selected.length;
        const comparable = typeof previous === "number" && previous > 0 && tokens * 2 >= previous * count;
        if (!sweep.single_until && count >= 2 && (comparable || (count === 2 && sweep.split_next_pair === true))) {
          // Retry the smaller packet locally, applying the same test to
          // each resulting pair. Keep the outer deadline through both halves.
          const end = selected.at(-1)!.slug;
          deferred[count === 2 ? "deferred_pair_tokens" : "deferred_batch_tokens"] = tokens;
          this.heldLimit = Math.floor(count / 2);
          if (this.heldLimit > 1) {
            sweep.retry_through_slug = splitBoundary(sweep.retry_through_slug, end) ?? end;
          } else {
            sweep.single_until = end;
            if (!sweep.retry_through_slug) delete sweep.retry_pair_tokens;
            delete sweep.split_next_pair;
          }
          selected.length = this.heldLimit;
          continue;
        }
        Object.assign(inputBudget, deferred);
        break;
      }
      if (selected.length === 1) {
        const page = selected[0]!;
        deferPage(this.store,kind,page,"segment-planned",{ input_budget:inputBudget });
        return segment(page,page.slug,complete,inputBudget);
      }
      if (!selected.length) {
        const report = { kind, status:structural.status, coverage, input_budget:inputBudget, decision:"empty", generation_id:generation };
        this.store.recordHealth(kind,String(structural.status),report,generation,started);
        return report;
      }
      selected.pop();
    }
    if (!selected.length) {
      const empty = {kind,status:structural.status,coverage,decision:"empty",generation_id:generation};
      this.store.recordHealth(kind,String(structural.status),empty,generation,started);
      return empty;
    }
    const allowed = new Set(selected.map(page => page.slug));
    const validateCandidate = (candidate: WikiProposal): void => {
      if (candidate.pages.some(page => this.store.wikiPage(page.slug) && !allowed.has(page.slug))) throw new ValidationError(["health repair cannot change an existing page outside the supplied audit batch"]);
      validateProposal(this.config, this.store, candidate);
    };
    const validate = (value: JsonObject): void =>
      validateCandidate(preserveVerifiedClaims(this.store, bindRepositoryEvidence(this.store, normalizeProposal(value))));
    this.attempt = { phase: "diagnosis", coverage, input_budget: inputBudget };
    const raw = await runWithEvidenceAliases(this.runner, "doctor", prompt(this.config, "doctor", packet), "proposal.schema.json", {
      validate,
      fresh: this.fresh,
      inputBudget: { maxChars: limits.chars, maxTokens: limits.tokens },
    });
    let proposal = preserveVerifiedClaims(this.store, bindRepositoryEvidence(this.store, normalizeProposal(raw)));
    validateCandidate(proposal);
    let review: ProposalReview | null = null;
    let published: Record<string, unknown> = { published: false, generation_id: generation };
    if (proposal.decision !== "noop") {
      const reviewPacket = { audit_kind: kind, structural_report: packet.structural_report, evidence, current_pages: pageViews, proposal };
      const budget = { maxChars: limits.chars, maxTokens: limits.tokens };
      try {
        this.attempt.phase = "review";
        const reviewPrompt = auditReviewPrompt(this.config, reviewPacket, `${kind} review`, budget,
          (value) => prompt(this.config, "skeptic", value),
          (info) => { inputBudget.review = info; });
        const readReview = reviewReader(this.config);
        const reviewRaw = await runWithEvidenceAliases(this.runner, "skeptic", reviewPrompt, "review.schema.json", {
          validate: readReview,
          fresh: this.fresh,
          inputBudget: budget,
        });
        review = readReview(reviewRaw);
        if (reviewObjection(review)) {
          this.attempt.phase = "adjudication";
          proposal = await new Pipeline(this.config, this.store, this.runner).adjudicate(proposal, review, reviewPacket, [], {
            ...budget, fresh: this.fresh, recordTransport: (info) => { inputBudget.adjudication = info; },
          });
          validateCandidate(proposal);
        }
      } catch (error) {
        // Multi-page batches still halve. Never publish an unreviewed draft,
        // retry its oversized packet, or count the abandoned repair as coverage.
        if (selected.length !== 1 || isUpdatePreempted(error)) throw error;
        const page = selected[0]!;
        const stage = this.attempt.phase;
        this.interruptedReview = {
          reviewPage: sha256(stableJson(page)),
          reviewNotes: redactText(stableJson({ stage, reason: proposal.reason, issues: proposal.issues, review })),
        };
        if (!(error instanceof AgentInputBudgetExceeded)) throw error;
        if (this.store.getState("current_generation") !== generation) throw new Error("health repair snapshot changed during audit");
        this.budgetAdjustments.push({ stage, attempted_pages: 1, reason: "review-needs-split",
          actual_chars: error.actualChars, estimated_tokens: error.actualTokens });
        deferPage(this.store, kind, page, "review-needs-split", this.interruptedReview);
        return segment(page, page.slug, complete, inputBudget);
      }
      if (this.store.getState("current_generation") !== generation) throw new Error("health repair snapshot changed during audit");
      published = this.publisher.publish(proposal, `${kind} wiki health repair`);
    }
    if (!published.published && this.store.getState("current_generation") !== generation) throw new Error("health snapshot changed during audit");
    const acceptable = new Set(["noop", "publish", "provisional", "disputed"]).has(proposal.decision);
    if (!acceptable) {
      for (const page of selected) deferPage(this.store,kind,page,"review-concern",{},21600,true);
      coverage = {...coverage, attempted_pages:selected.length,attempted_slugs:selected.map(p=>p.slug),audited_pages:0,audited_slugs:[],sweep_complete:false};
    }
    const debt = progressSummary(this.store,kind);
    coverage.pending_pages = debt.pending;
    const split = this.splitState(kind, sweep, selected.at(-1)?.slug ?? "", complete);
    const grow = !split.single_until && acceptable && !this.budgetAdjustments.length && adaptive < configuredPages &&
      selected.length === pageLimit && Number(inputBudget.prompt_chars) < limits.chars * 0.75 &&
      Number(inputBudget.estimated_prompt_tokens) < limits.tokens * 0.75;
    if (grow) {
      // A small, clean batch can recover from a previous split quickly. A
      // repair still grows one page at a time. Always preflight the next batch.
      const small = proposal.decision === "noop" && Number(inputBudget.prompt_chars) < limits.chars / 2 &&
        Number(inputBudget.estimated_prompt_tokens) < limits.tokens / 2;
      this.store.setState(`health_batch_limit_${kind}`, String(Math.min(configuredPages, small ? adaptive * 2 : adaptive + 1)));
    }
    const report = {
      kind,
      status: structural.status === "healthy" && acceptable ? debt.pending ? "partial" : "healthy" : "unhealthy",
      backlog:debt, ...(debt.pending ? {retry_after_seconds:auditRetrySeconds}:{}),
      structural_status: structural.status,
      generation_id: published.generation_id,
      decision: proposal.decision,
      issues: proposal.issues,
      review,
      published,
      coverage,
      input_budget: inputBudget,
      budget_adjustments: this.budgetAdjustments,
      runtime: "typescript",
    };
    // A lighter pair can grow again. Inside a split, keep comparing
    // pairs only until the original group has been processed.
    const keepThreshold = sweep.retry_through_slug ? split.retry_through_slug
      : sweep.single_until || (acceptable && selected.length === 2);
    this.store.setState(stateKey, stableJson({ generation_id: published.generation_id, offset: complete ? 0 : nextOffset,
      ...split,
      split_next_pair: acceptable && !complete && pageLimit === 1 ? sweep.split_next_pair : undefined,
      retry_pair_tokens: !complete && keepThreshold ? sweep.retry_pair_tokens : undefined,
      after_slug: complete ? debt.pending ? pages.at(-1)?.slug ?? "" : "" : selected.at(-1)?.slug ?? "", ...turn.ordinaryState, scan_complete:complete }));
    this.store.recordHealth(kind, report.status, report, String(report.generation_id ?? "") || null, started);
    return report;
  }
}

export function healthDue(config: BusinessWikiConfig, store: Store, kind: "structural" | "semantic" | "deep", force = false): boolean {
  if (force) return true;
  const latest = store.latestHealth(kind);
  if (!latest) return true;
  const finished = Date.parse(String(latest.finished_at ?? ""));
  if (!Number.isFinite(finished)) return true;
  const healthy = latest.status === "healthy";
  if (!healthy) {
    let retry = kind === "structural" ? 3_600_000 : 6 * 3_600_000;
    try {
      const report = object(JSON.parse(String(latest.report_json ?? "{}")));
      // This legacy preflight error made no Agent request. The new segmented
      // route can run on the next scheduled turn without overriding model cooldowns.
      if (kind !== "structural" && latest.status === "error" && String(report.error ?? "").includes("one bounded Wiki page exceeds semantic health input budget")) return true;
      const seconds = Number(report.retry_after_seconds);
      if (Number.isFinite(seconds) && seconds > 0) retry = Math.max(60, Math.min(21600, seconds)) * 1000;
      if (kind !== "structural" && latest.status === "partial" && Number(object(report.backlog).pending) > 0) {
        // A held finding keeps coverage partial, but is not permission to
        // launch a fresh batch every five minutes. Recheck current eligibility
        // so elapsed retries and newly arrived evidence can wake the lane.
        const now = Date.now();
        const ordinary = Number(object(config.health).batch_interval_hours ?? 1) * 3_600_000;
        if (now - finished >= ordinary) return true;
        // A batch that cleared several whole pages can use the midpoint
        // of the interval for unseen work. A lone page or held tail cannot
        // accelerate another scan on its own.
        const coverage = object(report.coverage);
        if (Number(coverage.audited_pages) >= 2 && Number(coverage.remaining_pages) > 0 &&
            now - finished >= Math.max(15 * 60_000, ordinary / 2)) return true;
        if (now - finished < Math.min(retry, auditRetrySeconds * 1000)) return false;
        return splitDue(store, kind, now - finished) || [...backlog(store, kind).values()].some(row => readyForReview(row, now));
      }
    } catch {}
    return Date.now() - finished >= retry;
  }
  if (kind !== "structural") {
    try {
      const report = JSON.parse(String(latest.report_json ?? "{}")) as { coverage?: { sweep_complete?: boolean } };
      if (report.coverage?.sweep_complete === false) {
        const elapsed = Date.now() - finished;
        return elapsed >= Number(object(config.health).batch_interval_hours ?? 1) * 3_600_000 || splitDue(store, kind, elapsed);
      }
    } catch {
      return true;
    }
  }
  const interval = kind === "structural"
    ? Number(object(config.health).structural_interval_hours ?? 24) * 3_600_000
    : kind === "semantic"
      ? Number(object(config.health).semantic_interval_days ?? 7) * 86_400_000
      : Number(object(config.health).deep_interval_days ?? 30) * 86_400_000;
  return Date.now() - finished >= interval;
}
