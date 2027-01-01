import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { AgentBudgetExhausted } from "./agent-budget.js";
import { AgentInvocationFailure, AgentProvidersCoolingDown, AgentRunner, invalidAgentOutput, type AgentRunTrace } from "./agent.js";
import { auditReviewPrompt, type AuditTransport } from "./audit-prompt.js";
import { runWithEvidenceAliases } from "./evidence-aliases.js";
import type {
  BusinessWikiConfig,
  EvidenceRecord,
  InvestigatorAnalysis,
  ProposalReview,
  QueueRow,
  WikiProposal,
} from "./contracts.js";
import {
  bindRepositoryEvidence,
  normalizeAnalysis,
  normalizeProposal,
  reviewReader,
  preserveVerifiedClaims,
  protectedExistingClaims,
} from "./normalization.js";
import { contextActionHints, evidenceContextSubjects } from "./context-identity.js";
import { learningFocus } from "./learning.js";
import { Publisher, wikiLinkTargets } from "./publisher.js";
import { formatContext, search } from "./retrieval.js";
import { automaticRecheckDelaySeconds, deferredRetry, outputRetryHint, proposalRetry, updateInterruption } from "./retry-policy.js";
import { authorizeSource, plaintextDeclaration } from "./storage-policy.js";
import { titleCandidates } from "./source-title.js";
import { Store } from "./store.js";
import { finishSourceWindow, prepareSourceWindow, type SourceWindow } from "./source-coverage.js";
import { estimatedTokenCount, safeSlug, sha256, stableJson, utcNow, within } from "./util.js";
import { isUpdatePreempted, throwIfUpdateRequested } from "./update-intent.js";
import { eventWindowAt, finishEventWindow, prepareEventWindow, type EventWindow } from "./event-coverage.js";
import {
  ValidationError,
  pageTitleKey,
  reviewObjection,
  validateProposal,
  validateWithSchema,
} from "./validation.js";

type JsonObject = Record<string, unknown>;

function workerConfig(config: BusinessWikiConfig): JsonObject {
  return config.worker && typeof config.worker === "object" && !Array.isArray(config.worker)
    ? (config.worker as JsonObject)
    : {};
}

function captureConfig(config: BusinessWikiConfig): JsonObject {
  return config.capture && typeof config.capture === "object" && !Array.isArray(config.capture)
    ? (config.capture as JsonObject)
    : {};
}

function proposalCapacity(config: BusinessWikiConfig, store: Store, requestedSlugs: string[]): Record<string, unknown> {
  const schema = JSON.parse(readFileSync(join(config._brain_home, "schema", "proposal.schema.json"), "utf8")) as JsonObject;
  const properties = schema.properties as JsonObject;
  const pageProperty = (((properties.pages as JsonObject).items as JsonObject).properties as JsonObject);
  const limits = {
    pages_per_proposal: Number((properties.pages as JsonObject).maxItems),
    claims_per_page: Number((pageProperty.claims as JsonObject).maxItems),
    sources_per_page: Number((pageProperty.sources as JsonObject).maxItems),
  };
  const requested = new Set(requestedSlugs.map(safeSlug));
  const pages = [...requested].flatMap(slug => {
    const page = store.wikiPage(slug);
    return page ? [page] : [];
  })
    .map((page) => ({
      slug: page.slug,
      title: page.title,
      claims: page.claims.length,
      verified_claims: page.claims.filter(claim => claim.status === "verified").length,
      sources: page.sources.length,
      remaining_claims: Math.max(0, limits.claims_per_page - page.claims.length),
      remaining_sources: Math.max(0, limits.sources_per_page - page.sources.length),
      saturated: page.claims.length >= limits.claims_per_page || page.sources.length >= limits.sources_per_page,
    }))
    .sort((left, right) => {
      if (left.saturated !== right.saturated) return left.saturated ? -1 : 1;
      return left.remaining_claims + left.remaining_sources - (right.remaining_claims + right.remaining_sources) || left.slug.localeCompare(right.slug);
    })
    .slice(0, 50);
  return {
    hard_limits: limits,
    rollover_rule:
      "Count all restored verified claims and sources toward the limits. If an update would overflow, leave the original intact and link narrowly scoped successor pages back to it.",
    existing_pages_near_capacity: pages,
  };
}

function validationReview(error: ValidationError, stage: string): ProposalReview {
  const capacity = error.errors.filter(
    (item) => item.includes(".claims: too many items") || item.includes(".sources: too many items"),
  );
  const actions = [...error.errors];
  let reason = stage;
  if (capacity.length > 0) {
    reason = `${stage}: page-capacity-overflow`;
    actions.unshift(
      "page-capacity-overflow: leave the mature page unchanged and move new claims into narrowly scoped successor pages; never remove protected verified claims or raise limits.",
    );
  }
  return { verdict: "revise", reason, unsupported_claims: [], conflicts: [], required_actions: actions };
}

function sourcePacket(records: EvidenceRecord[]): Array<Record<string, unknown>> {
  return records.map((record) => ({
    ...record,
    text: record.text.slice(0, 50_000),
    truncated: record.text.length > 50_000 || Boolean(record.metadata.compilation_window &&
      ((record.metadata.compilation_window as JsonObject).start_char !== 0 ||
        (record.metadata.compilation_window as JsonObject).end_char !== (record.metadata.compilation_window as JsonObject).extracted_chars ||
        (record.metadata.compilation_window as JsonObject).end_asset !== (record.metadata.compilation_window as JsonObject).extracted_assets ||
        !(record.metadata.compilation_window as JsonObject).extraction_complete)),
  }));
}

/** Persist authorized OCR as derived text, still bound to the immutable image source. */
export function retainAuthorizedVisualText(store: Store, records: EvidenceRecord[], manifest: JsonObject[], analysis: JsonObject): void {
  const bySource = new Map<string, string[]>();
  for (const raw of Array.isArray(analysis.assets) ? analysis.assets : []) {
    const asset = raw as JsonObject;
    const original = manifest.find(item => item.asset_id === asset.asset_id && item.locator === asset.locator);
    if (!original) continue;
    const visible = [String(asset.visible_text ?? ""), ...(Array.isArray(asset.regions) ? asset.regions.map(raw => String((raw as JsonObject).visible_text ?? "")) : [])].filter(Boolean).join("\n");
    const id = String(original.source_id);
    bySource.set(id, [...(bySource.get(id) ?? []), visible]);
  }
  for (const record of records) {
    const visible = (bySource.get(record.id) ?? []).join("\n").slice(0, 500_000);
    if (!visible || (!record.plaintext_authorized && !plaintextDeclaration(visible))) continue;
    const fullText = store.evidenceRecords([record.id])[0]?.text ?? record.text;
    const body = fullText.includes(visible) ? fullText : `${fullText}\n\n[Visual transcription]\n${visible}`;
    const database = store.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      authorizeSource(database, record.id, body, record.title, utcNow(), false);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    } finally { database.close(); }
    if (!record.text.includes(visible)) record.text = `${record.text}\n\n[Visual transcription]\n${visible}`;
    record.plaintext_authorized = true;
  }
}

const compactProposal = "\nRetry after an output limit. Write complete minified JSON. For a small change aim for one short paragraph " +
  "and one concise claim per distinct finding. Reuse citation aliases. Omit unrelated recaps. If a full replacement " +
  "would overflow, leave the original intact and link a focused successor for new evidence. Keep all supported " +
  "changes, scope, exceptions and citations. Never choose noop or discard evidence to fit.";

function rulingHint(proposal: WikiProposal, retry = false): string {
  if (retry) return compactProposal +
    " Resolve each objection once. Keep verified claims verbatim via local restoration where allowed. Cite corrections without repeating the debate or the full claim list in the body.";
  // A full replacement can already be large before the corrections. This
  // is a formatting hint only, never a limit on evidence or response size.
  if (estimatedTokenCount(JSON.stringify(proposal)) < 2_048) return "";
  return "\nReturn minified JSON. Address each objection once without repeating the discussion. " +
    "Keep verified claims verbatim via local restoration where allowed. Preserve every supported change, qualification and citation. Never choose noop to save space.";
}

function prompt(config: BusinessWikiConfig, role: string, packet: Record<string, unknown>, compact = false): string {
  const instructions = readFileSync(join(config._brain_home, "prompts", `${role}.md`), "utf8");
  const packetJson = compact ? JSON.stringify(packet) : JSON.stringify(packet, null, 2);
  return `${instructions}\n\n<workspace_packet>\n${packetJson}\n</workspace_packet>`;
}

function relevantContext(store: Store, records: EvidenceRecord[]): string {
  let query = records.map((record) => `${record.title} ${record.text.slice(0, 1500)}`).join("\n").slice(0, 10_000);
  if (!query.trim()) query = "workspace personal learning experience reference knowledge";
  const requested = Number(workerConfig(store.config).compile_context_chars ?? 20_000);
  const budget = Number.isFinite(requested) ? Math.max(8_000, Math.min(50_000, requested)) : 20_000;
  return formatContext(search(store, query, { limit: 8, includeSources: false, record: false }), budget, false, undefined, "selection");
}

// An answer can name a page outside the input selection, including a slug
// which did not yet exist. Bind cached answers to those targets as well.
function targets(proposal: WikiProposal): string[] {
  return [
    ...proposal.pages.flatMap(p => [p.slug, ...wikiLinkTargets(p.body, p.links), ...(p.applicability?.requires ?? []),
      ...(p.applicability?.conflicts ?? []), ...(p.applicability?.supersedes ?? [])]),
    ...proposal.issues.flatMap(issue => issue.related_slugs),
  ];
}

function targetRows(store: Store, slugs: string[]) {
  const db = store.connect();
  try {
    return db.prepare("SELECT slug,content_hash FROM pages WHERE slug IN (SELECT value FROM json_each(?)) ORDER BY slug")
      .all(JSON.stringify(slugs));
  } finally { store.release(db); }
}

function targetScope(store: Store, slugs: string[]): string {
  return slugs.length ? sha256(stableJson([slugs, targetRows(store, slugs)])) : "none";
}

// The publisher checks final titles, including every untouched page. Report
// only the affected draft slugs. Aliases and jointly renamed pages are legal.
function occupiedTitleSlugs(store: Store, proposal: WikiProposal): string[] {
  if (!proposal.pages.length) return [];
  const changed = new Set(proposal.pages.map(page => page.slug));
  const titles = new Map(proposal.pages.map(page => [pageTitleKey(page.title), page.slug]));
  const occupied = new Set<string>();
  const db = store.connect();
  try {
    for (const row of titleCandidates(db, proposal.pages.map(page => page.title.trim()))) {
      const slug = titles.get(pageTitleKey(String(row.title)));
      if (slug && !changed.has(String(row.slug))) occupied.add(slug);
    }
  } finally { store.release(db); }
  return [...occupied].sort();
}

// A review can introduce a misspelling even when the draft links are correct.
// Report absence only. Never infer a replacement or edit the candidate locally.
function unavailableLinkTargets(store: Store, proposal: WikiProposal, review: ProposalReview): string[] {
  const actions = review.required_actions.join("\n");
  const names = wikiLinkTargets(actions);
  for (const page of proposal.pages) {
    for (const slug of wikiLinkTargets(page.body, page.links)) names.add(slug);
  }
  if (!names.size) return [];
  for (const match of actions.matchAll(/[`"'“‘]([a-z0-9][a-z0-9-]{0,79})[`"'”’]/g)) names.add(match[1]!);
  for (const page of proposal.pages) names.delete(page.slug);
  if (!names.size) return [];
  for (const row of targetRows(store, [...names])) names.delete(String(row.slug));
  return [...names].slice(0, 40);
}

function repositorySnapshots(config: BusinessWikiConfig): Array<Record<string, unknown>> {
  const roots = Array.isArray(config.roots) ? config.roots : [];
  return roots.map((raw, index) => {
    const root = raw as Record<string, unknown>;
    return {
      repository: String(root.id ?? root.name ?? `root-${index + 1}`),
      path: String(root.path ?? root.root ?? ""),
      kind: String(root.kind ?? "workspace"),
    };
  });
}

function visualPacket(
  config: BusinessWikiConfig,
  records: EvidenceRecord[],
): { assets: Array<Record<string, unknown>>; images: string[] } {
  const multimedia = config.multimedia && typeof config.multimedia === "object" && !Array.isArray(config.multimedia)
    ? (config.multimedia as JsonObject)
    : {};
  const maximum = Math.max(1, Math.min(Number(multimedia.max_visual_assets_per_batch ?? 32), 48));
  const assets: Array<Record<string, unknown>> = [];
  for (const record of records) {
    const values = Array.isArray(record.metadata.visual_assets)
      ? record.metadata.visual_assets
      : record.media_type.startsWith("image/") && record.stored_path
        ? [{ asset_id: `asset-${record.content_hash.slice(0, 24)}`, stored_path: record.stored_path, locator: "image:full" }]
        : [];
    for (const raw of values) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const value = raw as Record<string, unknown>;
      const storedPath = String(value.stored_path ?? "");
      const path = join(config._brain_home, storedPath);
      if (!storedPath || !within(path, config._brain_home) || !existsSync(path)) continue;
      assets.push({
        source_id: record.id,
        plaintext_authorized: record.plaintext_authorized === true,
        asset_id: String(value.asset_id ?? `asset-${record.content_hash.slice(0, 24)}`),
        locator: String(value.locator ?? "image:full"),
        stored_path: storedPath,
        width: Number(value.width ?? 0),
        height: Number(value.height ?? 0),
        region: value.region ?? null,
        parent_asset_id: value.parent_asset_id ?? null,
        attachment_index: assets.length + 1,
        _absolute_path: path,
      });
      if (assets.length >= maximum) break;
    }
    if (assets.length >= maximum) break;
  }
  return {
    images: assets.map((asset) => String(asset._absolute_path)),
    assets: assets.map(({ _absolute_path: _ignored, ...asset }) => asset),
  };
}

function needsReview(
  config: BusinessWikiConfig, proposal: WikiProposal, analysis: InvestigatorAnalysis, retry?: ReturnType<typeof proposalRetry>,
): boolean {
  if (workerConfig(config).adaptive_review === false) return true;
  if (proposal.pages.length > 0) return true;
  if (proposal.decision === "disputed" || proposal.decision === "quarantine") return true;
  if (proposal.risk !== "low" || analysis.risk !== "low") return true;
  if (analysis.contradictions.length > 0) return true;
  // A fresh analysis can drop an earlier finding. Only a clean extraction
  // retry with no findings or issues can still take the low-risk shortcut.
  if (retry && (retry !== "extractor" || analysis.durable_items.length > 0 || proposal.issues.length > 0)) return true;
  return false;
}

export interface ProcessResult extends Record<string, unknown> {
  processed: number;
  published: boolean;
}

export class Pipeline {
  readonly config: BusinessWikiConfig;
  readonly store: Store;
  readonly runner: AgentRunner;
  readonly publisher: Publisher;
  private replayTrace: AgentRunTrace | undefined;

  constructor(config: BusinessWikiConfig, store: Store, runner?: AgentRunner) {
    this.config = config;
    this.store = store;
    this.runner = runner ?? new AgentRunner(config);
    this.publisher = new Publisher(config, store);
  }

  private runAgent(...args: Parameters<AgentRunner["run"]>): ReturnType<AgentRunner["run"]> {
    if (this.replayTrace) args[3] = { ...args[3], fresh: true, trace: this.replayTrace };
    return runWithEvidenceAliases(this.runner, ...args);
  }

  /** Caller holds the Worker lease. Replay publishes through the usual gates,
   * but never rewinds the original event's queue status or coverage cursor. */
  async replayEventWindow(eventId: string, offset: number, operationId: string, expectedSha256: string): Promise<Record<string, unknown>> {
    if (this.store.readOnly) throw new Error("event replay requires a writable owner Store");
    if (this.replayTrace) throw new Error("another event replay is active on this Pipeline");
    const record = this.store.evidenceRecords([eventId]).find(item => item.evidence_type === "event" && item.id === eventId);
    if (!record) throw new Error(`original event not found: ${eventId}`);
    if (sha256(record.text) !== expectedSha256) throw new Error("original event changed since replay planning");
    const window = eventWindowAt(this.config, record, offset);
    this.replayTrace = { operation_id: operationId, event_id: eventId, input_sha256: expectedSha256,
      window_start: window.start, window_end: window.end };
    try {
      const result = await this.compile([window.record]);
      return { ...result, start_char: window.start, end_char: window.end, total_chars: window.total };
    } finally { this.replayTrace = undefined; }
  }

  async processItems(table: "sources" | "events", rows: QueueRow[]): Promise<ProcessResult> {
    if (rows.length === 0) return { processed: 0, published: false };
    const multimedia = this.config.multimedia as JsonObject | undefined;
    const visualBudget = Math.max(1, Math.min(48, Number(multimedia?.max_visual_assets_per_batch ?? 32)));
    if (table === "sources" && rows.length > visualBudget) {
      this.store.requeueClaimedItems(table, rows.slice(visualBudget).map(row => row.id), "source batch exceeds visual review budget", true);
      rows = rows.slice(0, visualBudget);
    }
    const ids = rows.map((row) => row.id);
    let records = this.store.evidenceRecords(ids);
    const windows: SourceWindow[] = [];
    const eventWindows: EventWindow[] = [];
    let result: Record<string, unknown>;
    try {
      throwIfUpdateRequested();
      if (table === "sources") {
        for (const record of records) windows.push(await prepareSourceWindow(this.store, record, Math.max(1, Math.floor(visualBudget / records.length))));
        records = windows.map(window => window.record);
      } else { for (const record of records) eventWindows.push(prepareEventWindow(this.store, record)); records = eventWindows.map(window => window.record); }
      result = await this.compile(records, rows.length === 1 ? proposalRetry(rows[0]!.error) : undefined);
    } catch (error) {
      if (isUpdatePreempted(error)) {
        this.store.requeueClaimedItems(table, ids, updateInterruption);
        throw error;
      }
      if (error instanceof AgentBudgetExhausted || error instanceof AgentProvidersCoolingDown) {
        // A deferral refunds the attempt. Keep a single event isolated and
        // resume its existing review stage, even if the short reserve ran out.
        const cooling = error instanceof AgentProvidersCoolingDown;
        const reason = cooling ? `all Agent providers cooling down until ${error.retryAt}` : error.message;
        const prior = table === "events" && rows.length === 1 ? rows[0]!.error : undefined;
        this.store.deferClaimedItems(table, ids, cooling ? error.retryAt : new Date(Date.now()+60000).toISOString(),
          deferredRetry(prior, reason, cooling ? "cooldown" : "budget"));
        throw error;
      }
      const worker = workerConfig(this.config);
      const errorText = `${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : String(error)}`;
      try {
        this.store.recordQueueFailure(table, rows, errorText, error instanceof AgentInvocationFailure ? error.attempts : undefined);
      } catch {
        // Failure telemetry must never replace the original queue outcome.
      }
      let retryText = errorText;
      if (error instanceof AgentInvocationFailure) {
        const output = error.attempts.length > 0 && error.attempts.every(item =>
          item.category === "output-limit" || item.category === "invalid-output");
        if (output) {
          const kind = invalidAgentOutput(error) ? "invalid-output"
            : error.role === "adjudicator" && error.attempts.every(item => item.category === "output-limit")
              ? "ruling-limit" : "output-limit";
          retryText = outputRetryHint(rows, kind) + error.message;
        }
        // A rejected answer after correction consumes one record attempt.
        // Provider outages and shared failures still leave the attempt intact.
        if (error.retryAt && !(output && rows.length === 1)) {
          this.store.deferClaimedItems(table, ids, error.retryAt, retryText);
          throw error;
        }
      }
      this.store.failItems(
        table,
        rows,
        retryText,
        Number(worker.max_attempts ?? 5),
        Number(worker.base_retry_seconds ?? 60),
        automaticRecheckDelaySeconds(this.config, errorText),
        error instanceof AgentInvocationFailure ? error.retryAt : undefined,
      );
      throw error;
    }
    let requeuedAfterRecovery = 0;
    if (result.decision === "quarantine") {
      const reason = `Agent quarantine: ${String(result.reason ?? "no reliable conclusion")}`;
      this.store.quarantineItems(table, ids, reason, automaticRecheckDelaySeconds(this.config, reason));
    } else {
      if (table === "sources") {
        const complete = windows.map(window => ({ source_id: window.record.id, complete: finishSourceWindow(this.store, window),
          reviewed_chars: window.end, reviewed_assets: window.assetEnd }));
        result.source_coverage = complete;
      } else result.event_coverage = eventWindows.map(window => ({ event_id: window.record.id, complete: finishEventWindow(this.store, window), reviewed_chars: window.end, total_chars: window.total }));
      const worker = workerConfig(this.config);
      if (worker.requeue_on_agent_recovery !== false) {
        requeuedAfterRecovery = this.store.requeueRecoverableQuarantined(
          table,
          Number(worker.recovery_requeue_limit ?? 4),
        );
      }
    }
    return { processed: ids.length, published: Boolean(result.published), requeued_after_agent_recovery: requeuedAfterRecovery, ...result };
  }

  private async compile(records: EvidenceRecord[], outputRetry?: ReturnType<typeof proposalRetry>): Promise<Record<string, unknown>> {
    const snapshots = repositorySnapshots(this.config);
    const visual = visualPacket(this.config, records);
    const actions = contextActionHints(this.store, records.map(record => `${record.title}\n${record.text}`).join("\n"));
    const basePacket: Record<string, unknown> = {
      evidence_batch: records.map((record) => record.id).sort(),
      repositories: snapshots,
      context_subjects: evidenceContextSubjects(this.config, records),
      context_actions: actions.actions,
      context_action_catalog: actions.coverage,
      evidence: sourcePacket(records),
      relevant_wiki: relevantContext(this.store, records),
      learning_focus: learningFocus(this.store, records),
    };
    const images = visual.images;
    if (images.length > 0) {
      const visualAnalysis = await this.runAgent(
        "vision",
        prompt(this.config, "vision", { assets: visual.assets }),
        "vision.schema.json",
        {
          images,
          sensitive: true,
          validate: (value) => validateWithSchema(this.config, value, "vision.schema.json"),
        },
      );
      validateWithSchema(this.config, visualAnalysis, "vision.schema.json");
      retainAuthorizedVisualText(this.store, records, visual.assets, visualAnalysis as JsonObject);
      basePacket.evidence = sourcePacket(records);
      basePacket.visual_analysis = visualAnalysis;
      basePacket.visual_asset_manifest = visual.assets;
    }
    const analysisRaw = await this.runAgent(
      "investigator",
      prompt(this.config, "investigator", basePacket),
      "analysis.schema.json",
      {
        images,
        cacheScope: value => targetScope(this.store, normalizeAnalysis(value).existing_pages_to_update),
        validate: (value) => validateWithSchema(this.config, normalizeAnalysis(value), "analysis.schema.json"),
      },
    );
    const analysis = normalizeAnalysis(analysisRaw);
    validateWithSchema(this.config, analysis, "analysis.schema.json");
    const extractorPacket: Record<string, unknown> = {
      ...basePacket,
      investigator_analysis: analysis,
      proposal_capacity: proposalCapacity(this.config, this.store, analysis.existing_pages_to_update),
    };
    const retryInstructions = outputRetry === "redraft"
      ? compactProposal + " Even the compact ruling could not fit. Redraft from the full evidence for a new independent review. " +
        "State each distinct change once. Keep existing pages intact where a short linked update suffices. " +
        "Retain both sides of conflicts, exact identifiers, conditions and citations. Avoid duplicating long excerpts and issue lists in prose."
      : outputRetry === "extractor" || outputRetry === "both" ? compactProposal : "";
    const proposalRaw = await this.runAgent(
      "extractor",
      prompt(this.config, "extractor", extractorPacket) + retryInstructions,
      "proposal.schema.json",
      {
        images,
        cacheScope: value => targetScope(this.store, [...analysis.existing_pages_to_update, ...targets(normalizeProposal(value))]),
        validate: (value) => {
          const proposal = bindRepositoryEvidence(this.store, normalizeProposal(value));
          validateProposal(this.config, this.store, proposal, { preserveVerified: false });
        },
      },
    );
    let proposal = preserveVerifiedClaims(
      this.store,
      bindRepositoryEvidence(this.store, normalizeProposal(proposalRaw)),
    );
    const adjudicate = (objection: ProposalReview) =>
      this.adjudicate(proposal, objection, extractorPacket, images, { outputRetry: !!outputRetry && outputRetry !== "validation" });
    try {
      validateProposal(this.config, this.store, proposal);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      proposal = await adjudicate(validationReview(error, "extractor validation"));
    }
    let review: ProposalReview | null = null;
    if (needsReview(this.config, proposal, analysis, outputRetry)) {
      const reviewPacket = {
        ...extractorPacket,
        proposal,
        protected_existing_verified_claims: protectedExistingClaims(this.store, proposal),
      };
      const readReview = reviewReader(this.config);
      const reviewRaw = await this.runAgent(
        "skeptic",
        prompt(this.config, "skeptic", reviewPacket),
        "review.schema.json",
        {
          images,
          cacheScope: () => targetScope(this.store, [...analysis.existing_pages_to_update, ...targets(proposal)]),
          validate: readReview,
        },
      );
      review = readReview(reviewRaw);
      if (reviewObjection(review)) proposal = await adjudicate(review);
    }
    let published: Record<string, unknown>;
    try {
      published = this.publisher.publish(
        proposal,
        `compiled evidence: ${records.map((record) => record.id).join(", ")}`,
      );
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      proposal = await adjudicate(validationReview(error, "deterministic publication gates rejected the proposal"));
      published = this.publisher.publish(
        proposal,
        `adjudicated evidence: ${records.map((record) => record.id).join(", ")}`,
      );
    }
    return {
      ...published,
      decision: proposal.decision,
      risk: proposal.risk,
      reason: proposal.reason,
      review_verdict: review?.verdict ?? "not-required",
    };
  }

  async adjudicate(
    proposal: WikiProposal,
    review: ProposalReview,
    basePacket: Record<string, unknown>,
    images: string[],
    limits: { maxChars?: number; maxTokens?: number; validationFeedbackAttempt?: number; outputRetry?: boolean; fresh?: boolean; recordTransport?: (info: AuditTransport) => void } = {},
  ): Promise<WikiProposal> {
    const { proposal: _duplicateProposal, extractor_proposal: _previousProposal, ...context } = basePacket;
    const packet: Record<string, unknown> = {
      ...context,
      extractor_proposal: proposal,
      skeptic_or_gate_review: review,
      protected_existing_verified_claims: protectedExistingClaims(this.store, proposal),
    };
    const budget = limits.maxChars !== undefined || limits.maxTokens !== undefined
      ? { maxChars: limits.maxChars ?? Number.POSITIVE_INFINITY,
          ...(limits.maxTokens !== undefined ? { maxTokens: limits.maxTokens } : {}) }
      : undefined;
    const unavailable = budget ? [] : unavailableLinkTargets(this.store, proposal, review);
    if (unavailable.length) packet.unavailable_link_targets = unavailable;
    const occupied = budget ? [] : occupiedTitleSlugs(this.store, proposal);
    if (occupied.length) packet.occupied_title_slugs = occupied;
    const adjudicatorPrompt = budget
      ? auditReviewPrompt(this.config, packet, "adjudicator", budget,
          (value) => prompt(this.config, "adjudicator", value, true), limits.recordTransport)
      : prompt(this.config, "adjudicator", packet) + rulingHint(proposal, limits.outputRetry) +
        (occupied.length ? "\nEach draft in occupied_title_slugs uses the title of a different existing page. " +
          "Give the draft a distinct title grounded in its scope or date. Keep its slug and evidence. " +
          "Never infer identity from a title, overwrite the other page, or drop a finding to avoid the collision." : "") +
        (unavailable.length ? "\nNames in unavailable_link_targets are missing as Wiki destinations only. " +
          "Keep valid links exactly spelled. Use existing or jointly proposed targets in links and [[...]]. " +
          "Preserve supported text and code. Never guess a replacement." : "");
    let rejected: { proposal: WikiProposal; error: ValidationError } | null = null;
    const analysis = context.investigator_analysis as InvestigatorAnalysis | undefined;
    let raw: JsonObject;
    try {
      raw = await this.runAgent("adjudicator", adjudicatorPrompt, "proposal.schema.json", {
        images, fresh: Boolean(limits.fresh || occupied.length),
        ...(budget ? { inputBudget: budget } : {
          cacheScope: (value: JsonObject) => targetScope(this.store, [
            ...(analysis?.existing_pages_to_update ?? []), ...targets(proposal), ...targets(normalizeProposal(value)),
          ]),
        }),
        validate: (value) => {
          const protectedProposal = preserveVerifiedClaims(
            this.store,
            bindRepositoryEvidence(this.store, normalizeProposal(value)),
          );
          try { validateProposal(this.config, this.store, protectedProposal); }
          catch (error) {
            if (error instanceof ValidationError) rejected = { proposal: protectedProposal, error };
            throw error;
          }
        },
      });
    } catch (error) {
      // A semantic gate needs its exact failed candidate and diagnostic, not an
      // unchanged retry. Network/auth/timeouts never enter this correction path.
      const failure = rejected as { proposal: WikiProposal; error: ValidationError } | null;
      if (failure && (limits.validationFeedbackAttempt ?? 0) < 1) {
        return this.adjudicate(failure.proposal,
          validationReview(failure.error, "adjudicator candidate rejected; correct these exact deterministic gates without inventing missing pages or evidence"),
          context, images, { ...limits, validationFeedbackAttempt: 1 });
      }
      throw error;
    }
    const adjudicated = preserveVerifiedClaims(
      this.store,
      bindRepositoryEvidence(this.store, normalizeProposal(raw)),
    );
    validateProposal(this.config, this.store, adjudicated);
    return adjudicated;
  }
}

export function eventBatchReady(config: BusinessWikiConfig, store: Store, force = false): boolean {
  const stats = store.eventBatchStats();
  if (stats.count === 0) return false;
  if (force) return true;
  const capture = captureConfig(config);
  if (stats.priority >= 10) return true;
  if (stats.count >= Number(capture.min_batch_events ?? 6)) return true;
  if (stats.bytes >= Number(capture.max_batch_bytes ?? 98_304)) return true;
  const now = Date.now();
  const oldest = Date.parse(stats.oldest);
  const newest = Date.parse(stats.newest);
  if (Number.isFinite(oldest) && now - oldest >= Number(capture.max_wait_seconds ?? 300) * 1000) return true;
  return Number.isFinite(newest) && now - newest >= Number(capture.idle_seconds ?? 30) * 1000;
}
