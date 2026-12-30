import { replayLearning } from "./learning.js";
import { directOutcome, directPages, queryUsage } from "./query-usage.js";
import { performance } from "node:perf_hooks";
import type { SQLInputValue } from "node:sqlite";

import type { SearchFilters, SearchResult, SourceResult } from "./contracts.js";
import { formatContext, search, type SearchOptions } from "./retrieval.js";
import { PAGE_FRESHNESS_SQL, verifiedForUse } from "./page-evidence.js";
import { Store } from "./store.js";
import { taskContextReader, renderTaskContext, type TaskContext } from "./task-context.js";
import { queryOutcomes, type QueryOutcome } from "./knowledge-outcomes.js";
import { directoryGuidance, renderDirectoryGuidance, type DirectoryGuidance } from "./local-guidance.js";

type Row = Record<string, SQLInputValue>;

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function numberValue(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

function cutoff(days: number): string {
  return new Date(Date.now() - Math.max(1, days) * 86_400_000).toISOString();
}


export interface KnowledgeValueReport {
  usage: ReturnType<typeof queryUsage>;
  learning: ReturnType<typeof replayLearning>;
  period_days: number;
  query_count: number;
  no_result_count: number;
  no_result_rate: number;
  feedback_count: number;
  feedback: Record<string, number>;
  automatic_feedback_count: number;
  impact: {
    linked: number;
    judged: number;
    solved: number;
    partial: number;
    unhelpful: number;
    misled: number;
    unknown: number;
  };
  automatic: {
    assessed_count: number;
    judged_count: number;
    helped_count: number;
    partial_count: number;
    misled_count: number;
    adopted_count: number;
    not_helped_count: number;
    unknown_count: number;
    coverage: number;
    helpful_rate: number | null;
    adopted_page_count: number;
    last_run: string | null;
    last_error: string | null;
    recent: Array<QueryOutcome & { query: string }>;
  };
  useful_rate: number | null;
  average_duration_ms: number;
  p95_duration_ms: number;
  average_context_chars: number;
  reused_page_count: number;
  top_pages: Array<{ slug: string; title: string; uses: number; tier: string }>;
  unused_page_count: number;
  unused_pages: Array<{ slug: string; title: string }>;
  recent_misses: Array<Record<string, string>>;
  recent_feedback: Array<Record<string, string>>;
  recent_corrections: Array<Record<string, string>>;
  recent_traces: Array<{
    trace_id: string;
    query_id: string;
    query: string;
    mode: string;
    frontend: string;
    created_at: string;
    duration_ms: number;
    context_chars: number;
    result_count: number;
    no_result: boolean;
    filters: Record<string, unknown>;
    pages: Array<{ slug: string; title: string; status: string; page_type: string }>;
    sources: Array<{ id: string; title: string; kind: string; status: string }>;
    source_ids: string[];
    task_context: {
      id: string | null;
      complete: boolean | null;
      subjects: string[];
      actions: string[];
      delivered: string[];
      omitted: string[];
      required_count: number;
      omitted_count: number;
      gap_kinds: string[];
    };
  }>;
}

export function knowledgeValueReport(store: Store, days = 30): KnowledgeValueReport {
  const database = store.connect();
  try {
    const since = cutoff(days);
    const outcomes = queryOutcomes(store, since);
    const queries = database
      .prepare("SELECT * FROM query_log WHERE created_at >= ? ORDER BY created_at DESC")
      .all(since) as Row[];
    const feedbackRows = database
      .prepare(
        `SELECT f.*, q.query FROM query_feedback f
         JOIN query_log q ON q.id=f.query_id
         WHERE q.created_at >= ? ORDER BY f.created_at DESC, f.rowid DESC`,
      )
      .all(since) as Row[];
    // Conversation corrections are review signals, not judgments about Wiki usefulness.
    // A query gets one explicit judgment; a later rating replaces its earlier rating.
    const automaticFeedback = feedbackRows.filter((row) => text(row.source) === "hook-auto");
    const judgedQueries = new Set<string>();
    const explicitFeedback = feedbackRows.filter((row) => {
      const queryId = text(row.query_id);
      if (text(row.source) === "hook-auto" || judgedQueries.has(queryId)) return false;
      judgedQueries.add(queryId);
      return true;
    });
    const pageRows = database.prepare("SELECT slug,title,status,page_type FROM pages ORDER BY slug").all() as Row[];
    const tierRows = database.prepare("SELECT page_slug, tier FROM page_tiers").all() as Row[];
    const pageMetadata = new Map(pageRows.map((row) => [text(row.slug), {
      slug: text(row.slug), title: text(row.title), status: text(row.status), page_type: text(row.page_type),
    }]));
    const titles = new Map(pageRows.map((row) => [text(row.slug), text(row.title)]));
    const tiers = new Map(tierRows.map((row) => [text(row.page_slug), text(row.tier)]));
    const traceSourceIds = [...new Set(queries.flatMap((row) => parseJson<string[]>(row.source_ids_json, [])))].slice(0, 300);
    const sourceMetadata = new Map<string, { id: string; title: string; kind: string; status: string }>();
    if (traceSourceIds.length > 0) {
      const placeholders = traceSourceIds.map(() => "?").join(",");
      const sourceRows = database.prepare(`SELECT id,title,kind,status FROM sources WHERE id IN (${placeholders})`).all(...traceSourceIds) as Row[];
      for (const row of sourceRows) {
        const id = text(row.id);
        sourceMetadata.set(id, { id, title: text(row.title), kind: text(row.kind), status: text(row.status) });
      }
    }
    const pageHits = new Map<string, number>();
    const durations: number[] = [];
    let contextChars = 0;
    const misses: Array<Record<string, string>> = [];
    for (const row of queries) {
      for (const slug of directPages(row)) {
        pageHits.set(slug, (pageHits.get(slug) ?? 0) + 1);
      }
      durations.push(Math.max(0, numberValue(row.duration_ms)));
      contextChars += Math.max(0, numberValue(row.context_chars));
      if (directOutcome(row) === "miss") {
        misses.push({
          query_id: text(row.id),
          query: text(row.query),
          created_at: text(row.created_at),
          mode: text(row.mode || "search"),
        });
      }
    }
    const feedback: Record<string, number> = {};
    for (const row of explicitFeedback) {
      const rating = text(row.rating);
      feedback[rating] = (feedback[rating] ?? 0) + 1;
    }
    const judged = explicitFeedback.length - (feedback.unknown ?? 0);
    const sortedDurations = [...durations].sort((left, right) => left - right);
    const p95Index = Math.max(0, Math.ceil(sortedDurations.length * 0.95) - 1);
    const topPages = [...pageHits]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 20)
      .map(([slug, uses]) => ({
        slug,
        title: titles.get(slug) ?? slug,
        uses,
        tier: tiers.get(slug) ?? "hot",
      }));
    const unusedPages = [...titles]
      .filter(([slug]) => !pageHits.has(slug))
      .slice(0, 30)
      .map(([slug, title]) => ({ slug, title }));
    const recentTraces = queries.slice(0, 30).map((row) => {
      const pageSlugs = [...new Set(directPages(row))].slice(0, 24);
      const sourceIds = [...new Set(parseJson<string[]>(row.source_ids_json, []))].slice(0, 40);
      const context = parseJson<Record<string, unknown>>(row.context_json, {});
      const complete = typeof context.complete === "boolean" ? context.complete : null;
      return {
        trace_id: text(row.id),
        query_id: text(row.id),
        query: text(row.query),
        mode: text(row.mode || "search"),
        frontend: text(row.frontend || "unknown"),
        created_at: text(row.created_at),
        duration_ms: numberValue(row.duration_ms),
        context_chars: numberValue(row.context_chars),
        result_count: numberValue(row.result_count),
        no_result: directOutcome(row, context) === "miss",
        filters: parseJson<Record<string, unknown>>(row.filters_json, {}),
        pages: pageSlugs.map((slug) => pageMetadata.get(slug) ?? { slug, title: slug, status: "unknown", page_type: "" }),
        sources: sourceIds.map((id) => sourceMetadata.get(id) ?? { id, title: id, kind: "", status: "unknown" }),
        source_ids: sourceIds,
        task_context: {
          id: text(context.id) || null,
          complete,
          subjects: stringArray(context.subjects),
          actions: stringArray(context.actions),
          delivered: stringArray(context.delivered),
          omitted: stringArray(context.omitted),
          required_count: numberValue(context.required_count),
          omitted_count: numberValue(context.omitted_count),
          gap_kinds: stringArray(context.gap_kinds),
        },
      };
    });
    const assessed = [...outcomes.values()];
    const helped = assessed.filter(row => row.status === "helped");
    const partial = assessed.filter(row => row.status === "partial");
    const misled = assessed.filter(row => row.status === "misled");
    const adopted = assessed.filter(row => ["helped", "partial", "adopted", "misled"].includes(row.status));
    const notHelped = assessed.filter(row => row.status === "not_helped");
    const judgedOutcomes = helped.length + partial.length + notHelped.length + misled.length;
    // A trace can have both a model estimate and feedback. Count it once,
    // preserving an explicit "unknown" and retaining both original reports.
    const verdicts = new Map<string, string>(assessed.map(row => [row.query_id, row.status]));
    for (const row of explicitFeedback) verdicts.set(text(row.query_id), text(row.rating));
    const impact = { linked: verdicts.size, judged: 0, solved: 0, partial: 0, unhelpful: 0, misled: 0, unknown: queries.length };
    const decided = new Set<string>();
    for (const [id, status] of verdicts) {
      if (status === "helped" || status === "useful") impact.solved++;
      else if (status === "partial") impact.partial++;
      else if (status === "misled") impact.misled++;
      else if (["not_helped", "unhelpful", "incorrect", "outdated"].includes(status)) impact.unhelpful++;
      else continue;
      decided.add(id);
    }
    impact.judged = decided.size;
    impact.unknown -= decided.size;
    const usage = queryUsage(database, queries, since, decided);
    const directKnown = usage.direct_hits + usage.direct_misses;
    const queryTexts = new Map(queries.map(row => [text(row.id), text(row.query)]));
    return {
      period_days: Math.max(1, days),
      query_count: queries.length,
      usage,
      learning: replayLearning(store, since, buildSearchContext),
      impact,
      no_result_count: usage.direct_misses,
      no_result_rate: directKnown ? usage.direct_misses / directKnown : 0,
      feedback_count: explicitFeedback.length,
      feedback,
      automatic_feedback_count: automaticFeedback.length,
      automatic: {
        assessed_count: assessed.length,
        judged_count: judgedOutcomes,
        helped_count: helped.length,
        partial_count: partial.length,
        misled_count: misled.length,
        adopted_count: adopted.length,
        not_helped_count: notHelped.length,
        unknown_count: queries.length - adopted.length - notHelped.length,
        coverage: queries.length ? judgedOutcomes / queries.length : 0,
        helpful_rate: judgedOutcomes ? (helped.length + partial.length) / judgedOutcomes : null,
        adopted_page_count: new Set(adopted.flatMap(row => row.page_slugs)).size,
        last_run: store.getState("knowledge-value.last-success"),
        last_error: store.getState("knowledge-value.last-error") || null,
        recent: assessed.sort((a, b) => b.evaluated_at.localeCompare(a.evaluated_at)).slice(0, 30).map(row => ({ ...row, query: queryTexts.get(row.query_id) ?? "" })),
      },
      useful_rate: judged > 0 ? ((feedback.useful ?? 0) + (feedback.partial ?? 0)) / judged : null,
      average_duration_ms:
        durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) / durations.length : 0,
      p95_duration_ms: sortedDurations[p95Index] ?? 0,
      average_context_chars: queries.length > 0 ? contextChars / queries.length : 0,
      reused_page_count: pageHits.size,
      top_pages: topPages,
      unused_page_count: [...titles.keys()].filter(slug=>!pageHits.has(slug)).length,
      unused_pages: unusedPages,
      recent_misses: misses.slice(0, 30),
      recent_feedback: explicitFeedback.slice(0, 30).map((row) => ({
        feedback_id: text(row.id),
        query_id: text(row.query_id),
        query: text(row.query),
        rating: text(row.rating),
        source: text(row.source),
        note: text(row.note),
        created_at: text(row.created_at),
      })),
      recent_corrections: automaticFeedback.slice(0, 30).map((row) => ({
        feedback_id: text(row.id),
        query_id: text(row.query_id),
        query: text(row.query),
        created_at: text(row.created_at),
      })),
      recent_traces: recentTraces,
    };
  } finally {
    database.close();
  }
}

interface ForegroundTimings { applicability: number; delivery: number; search: number; rendering: number; total: number; retries: number }
export interface TaskBrief extends Pick<SearchResult, "comparison"> {
  timings_ms: ForegroundTimings;
  query: string;
  generation: string | null;
  filters: SearchFilters;
  current_directory: DirectoryGuidance;
  task_context: Omit<TaskContext, "entries"> & { entries: Array<Record<string, unknown>>; omitted: string[]; omitted_count: number; entry_count: number; gap_count: number; gap_summary: Record<string, number>; next_gap_offset: number | null; pending: string[]; legacy_candidate_count: number; next_offset: number | null };
  project_context: { project_root: string | null; project_key: string | null; rules: Array<Record<string, unknown>>; omitted_rules: number; candidate_limit_reached: boolean };
  facts: Array<Record<string, unknown>>;
  cautions: Array<Record<string, unknown>>;
  raw_sources: SourceResult[];
  unknowns: string[];
  markdown: string;
  trace_id: string | null;
}

export interface TaskBriefOptions extends Pick<SearchOptions,"limit"|"mode"|"includeSources"|"includeEphemeral"> {
  filters?: SearchFilters;
  maxChars?: number;
  record?: boolean;
  frontend?: string;
  cwd?: string;
  subjects?: string[];
  actions?: string[];
  compact?: boolean;
  structured?: boolean;
  onRead?: (view:Store,result:SearchResult)=>void;
  gapOffset?: number;
  contextOffset?: number;
  contextId?: string;
}

export function buildBrief(store: Store, query: string, options: TaskBriefOptions = {}): TaskBrief {
  const { search_result: _result, ...brief } = buildContextPacket(store, query, options);
  return brief;
}

/** Both agent-facing entry points use the same applicability/delivery path. */
export function buildSearchContext(store: Store, query: string,
  options: TaskBriefOptions & Pick<SearchOptions, "limit" | "mode" | "includeSources" | "includeEphemeral"> = {},
): SearchResult & Pick<TaskBrief, "task_context" | "markdown" | "current_directory" | "timings_ms"> {
  const packet = buildContextPacket(store, query, options, {
    limit: options.limit ?? store.config.retrieval?.default_limit ?? 5,
    mode: options.mode ?? "auto",
    includeSources: options.includeSources ?? true,
    includeEphemeral: options.includeEphemeral ?? false,
  });
  return { ...packet.search_result, timings_ms: packet.timings_ms, task_context: packet.task_context, current_directory: packet.current_directory, markdown: packet.markdown, trace_id: packet.trace_id };
}

function buildContextPacket(store: Store, query: string, options: TaskBriefOptions,
  searchOptions?: Pick<SearchOptions, "limit" | "mode" | "includeSources" | "includeEphemeral">,
): TaskBrief & { search_result: SearchResult } {
  const started = performance.now();
  for (const offset of [options.contextOffset, options.gapOffset]) {
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) throw new Error("context offset must be a non-negative integer");
  }
  const paginating = Boolean(options.contextId || options.contextOffset || options.gapOffset);
  if (paginating && !options.contextId) throw new Error("Continuation requires the context ID. Restart from the first page.");
  const readContext = taskContextReader(query, {
    filters: options.filters ?? {}, cwd: options.cwd ?? store.config._workspace_root,
    ...(options.subjects?.length ? { subjects: options.subjects } : {}),
    ...(options.actions ? { actions: options.actions } : {}),
  });
  for (let retries = 0; ; retries++) {
    const { packet, receipt } = store.readSnapshot(view => readPacket(view, query, options, started, retries, readContext, searchOptions));
    // The snapshot is internally consistent even if a writer has moved on.
    // A first read can refresh once, before any telemetry is committed.
    if (packet.generation !== store.getState("current_generation")) {
      if (paginating) throw new Error("task context changed; restart pagination from the current generation");
      if (!retries) continue;
    }
    if (options.record) {
      const traceId = store.recordQuery(receipt);
      packet.trace_id = traceId;
      packet.markdown = packet.markdown.replace("Trace: not-recorded", `Trace: ${traceId}`);
    }
    packet.timings_ms.total = Math.round(performance.now() - started);
    return packet;
  }
}

function readPacket(store: Store, query: string, options: TaskBriefOptions, started: number, retries: number,
  readContext: (store: Store) => TaskContext,
  searchOptions?: Pick<SearchOptions, "limit" | "mode" | "includeSources" | "includeEphemeral">,
): { packet: TaskBrief & { search_result: SearchResult }; receipt: Parameters<Store["recordQuery"]>[0] } {
  const t0 = performance.now();
  const filters = options.filters ?? {};
  const context = readContext(store);
  const t1 = performance.now();
  if (options.contextId && options.contextId !== context.id) throw new Error("task context changed; restart pagination for the current query/subject/action/generation");
  if (options.maxChars !== undefined && !Number.isFinite(options.maxChars)) throw new Error("max-chars must be finite");
  const maxChars = Math.min(50_000, Math.max(1000, Math.trunc(options.maxChars ?? 18_000)));
  // Reserve half the foreground packet for the concrete question's evidence.
  // Every requirement remains in the resumable receipt, including pending refs.
  const delivery = renderTaskContext(context, Math.max(700, Math.floor(maxChars * 0.5)), options.contextOffset ?? 0);
  const identity = store.directoryIdentity(options.cwd ?? store.config._workspace_root);
  const currentDirectory = directoryGuidance(store.config, options.cwd ?? store.config._workspace_root);
  const contextRules = delivery.delivered.map(({ page, reason, required_by }) => ({
    slug: page.slug, title: page.title, status: page.status, freshness: page.freshness,
    ...(page.freshness_requires_review ? { freshness_requires_review: true } : {}),
    ...(page.review ? { review: page.review } : {}),
    summary: page.summary, validity_scope: page.validity_scope, sources: page.sources,
    applicability: page.applicability ?? null, reason, required_by,
  }));
  const t2 = performance.now();
  const result = search(store, query, {
    cwd: options.cwd ?? store.config._workspace_root,
    limit: options.limit ?? 12,
    includeSources: options.includeSources ?? true,
    includeEphemeral: options.includeEphemeral ?? false,
    record: false,
    filters,
    mode: options.mode ?? "brief",
    task: context,
    explicitSubject: Boolean(options.subjects?.length),
    ...searchOptions,
  });
  options.onRead?.(store,result);
  const t3 = performance.now();
  if (result.current_generation !== context.generation) throw new Error("task context generation changed during retrieval; retry the brief");
  const facts = result.pages
    .filter(verifiedForUse)
    .slice(0, 8)
    .map((page) => ({
      slug: page.slug,
      title: page.title,
      summary: page.summary,
      validity_scope: page.validity_scope,
      sources: page.sources,
    }));
  const cautions = result.pages
    .filter(page => !verifiedForUse(page))
    .slice(0, 8)
    .map((page) => ({
      slug: page.slug,
      title: page.title,
      status: page.status,
      freshness: page.freshness,
      ...(page.freshness_requires_review ? { freshness_requires_review: true } : {}),
      ...(page.review ? { review: page.review } : {}),
      summary: page.summary,
    }));
  const unknowns = context.project_choices ? ["项目名称不唯一，请选择完整项目标识。"] :
    result.pages.length === 0 ? ["没有检索到可直接复用的知识"] : [];
  const gapOffset = options.gapOffset ?? 0;
  const summary = new Map<string, number>();
  for (const gap of context.gaps) summary.set(gap.kind, (summary.get(gap.kind) ?? 0) + 1);
  const chunks = context.gaps.flatMap(gap => Array.from({length: Math.max(1, Math.ceil(gap.pages.length / 64))},
    (_, i) => ({ ...gap, pages: gap.pages.slice(64 * i, 64 * (i + 1)), page_offset: i * 64, total_pages: gap.pages.length })));
  if (!Number.isInteger(gapOffset) || gapOffset < 0 || gapOffset > chunks.length) throw new Error("Invalid gap offset");
  const gapEnd = options.compact || gapOffset ? Math.min(chunks.length, gapOffset + 24) : chunks.length;
  const packet = {
    query,
    generation: result.current_generation,
    ...(result.comparison ? { comparison: result.comparison } : {}),
    filters,
    current_directory: currentDirectory,
    task_context: {
      id: context.id, generation: context.generation, complete: delivery.complete,
      entry_count: context.entries.length, omitted_count: delivery.omitted.length,
      next_offset: delivery.next_offset, pending: delivery.pending,
      cwd_subject: context.cwd_subject, subjects: context.subjects, targets: context.targets, actions: context.actions,
      ...(context.project_choices ? { project_choices: context.project_choices } : {}),
      action_resolution: context.action_resolution,
      execution: context.execution,
      entries: contextRules, omitted: delivery.omitted.slice(0, 64),
      gaps: chunks.slice(gapOffset, gapEnd), gap_count: context.gaps.length, gap_summary: Object.fromEntries(summary),
      next_gap_offset: gapEnd < chunks.length ? gapEnd : null,
      indexed_pages: context.indexed_pages, unindexed_pages: context.unindexed_pages,
      legacy_candidates: context.legacy_candidates.slice(0, 64), legacy_candidate_count: context.legacy_candidates.length,
    },
    // Compatibility projection; no separate policy keyword retrieval remains.
    project_context: { project_root: identity?.root ?? null, project_key: identity?.aliases[0] ?? null, rules: contextRules, omitted_rules: delivery.omitted.length, candidate_limit_reached: context.gaps.some(gap => gap.kind === "dependency_limit") },
    facts,
    cautions,
    raw_sources: result.sources.slice(0, 8),
    unknowns,
  };
  // Source FTS may rank a broad document ahead of an exact page whose evidence
  // is a captured event. Expose the precise page/source lookup before that long
  // text stream, while clearly labeling this as a lead rather than a quotation.
  const leadBlocks: string[] = [];
  const leadSlugs: string[] = [];
  const leadBudget = Math.min(2400, Math.floor(maxChars * 0.15));
  for (const page of result.pages.slice(0, 4)) {
    const refs = [...new Set(page.sources.map(source => String(source.source_id ?? "")).filter(Boolean))].slice(0, 3);
    const summary = page.summary.length > 220 ? `${page.summary.slice(0, 220)}… [partial summary; inspect the record]` : page.summary;
    const scope = page.validity_scope.length > 200 ? "[scope not delivered in this lead; inspect the full page before applying it]" : page.validity_scope;
    const block = `- [compiled lead; ${page.review ? page.review.kind + "; " : ""}${page.status}/${page.freshness_requires_review ? "code review pending" : page.freshness}] ${page.title} (\`${page.slug}\`)\n  ${summary}\n  Scope: ${scope}\n  Inspect: context page ${page.slug}${refs.length ? `; context source ${refs.join("; context source ")}` : ""}`;
    if ([...leadBlocks, block].join("\n").length + 190 > leadBudget) break;
    leadBlocks.push(block); leadSlugs.push(page.slug);
  }
  const leads = leadBlocks.length ? `## Specific evidence to inspect\nCompiled leads are not original evidence or new authority. Inspect the matching record before concluding.\n${leadBlocks.join("\n")}\n\n` : "";
  // Absolute paths can be long in a nested checkout. Use spare capacity from
  // the task section only, keeping the original space for concrete evidence.
  // Short packets where routing is disabled keep their existing budget.
  const guideAllowance = Math.min(1400, Math.floor(maxChars * 0.12));
  const spare = Math.max(0, Math.floor(maxChars * 0.5) - delivery.markdown.length);
  const guides = renderDirectoryGuidance(currentDirectory,
    guideAllowance < 600 ? guideAllowance : Math.min(4096, guideAllowance + spare));
  const shown = { pages: [] as string[], sources: [] as string[], references: [] as string[] };
  const notice = !context.project_choices && !result.pages.length && !result.sources.length ? "No direct matches. Task requirements are separate.\n" : "";
  const prefix = guides + leads + (guides.length + leads.length + notice.length + delivery.markdown.length <= maxChars ? notice : "") + delivery.markdown;
  const markdown = prefix + formatContext(result, Math.max(0, maxChars - prefix.length), !searchOptions, shown);
  const structured = options.structured || options.frontend==="ui";
  const visiblePages = new Set(structured ? (searchOptions ? result.pages : [...facts,...cautions]).map(page=>page.slug) : []);
  for (const slug of [...leadSlugs,...shown.pages]) visiblePages.add(slug);
  const delivered = delivery.delivered.map(entry=>entry.page.slug);
  const visibleSources = new Set(structured ? (searchOptions ? result.sources : packet.raw_sources).map(source=>source.source_id) : []);
  for (const id of shown.sources) visibleSources.add(id);
  const shownEvidence = new Set([...result.pages.filter(page=>visiblePages.has(page.slug) || shown.references.includes(page.slug)),
    ...delivery.delivered.map(entry=>entry.page)].flatMap(page=>page.sources.map(ref=>String(ref.source_id ?? "")).filter(Boolean)));
  const receipt: Parameters<Store["recordQuery"]>[0] = {
      query, generation: context.generation,
      ...(result.query_plan ? { plan: result.query_plan } : {}),
      resultSlugs: result.pages.map(page => page.slug), contextSlugs: delivered,
      sourceIds: result.sources.map(source => source.source_id),
      durationMs: performance.now() - started,
      mode: result.mode,
      filters,
      frontend: options.frontend ?? "ts-cli",
      cwd: options.cwd ?? "",
      contextChars: markdown.length,
      taskContext: {
        id: context.id, complete: delivery.complete, receipt_version: 2,
        ...(context.project_choices ? { project_ambiguous: true } : {}),
        direct_pages: result.pages.map(page => page.slug),
        ...(options.contextId ? { continuation: true } : {}),
        replay: {
          subjects: options.subjects ?? [], actions: options.actions ?? [],
          limit: searchOptions?.limit ?? options.limit ?? 12, max_chars: maxChars,
          include_sources: options.includeSources ?? true, include_ephemeral: options.includeEphemeral ?? false,
        },
        delivery_scope: options.frontend==="ui" ? "awaiting-render":"output",
        shown_pages:[...visiblePages], shown_sources:[...visibleSources], visible_evidence:[...shownEvidence], reference_only:shown.references,
        subjects: context.subjects.slice(0, 16), actions: context.actions.slice(0, 16),
        delivered,
        omitted: delivery.omitted.slice(0, 64), legacy_candidates: context.legacy_candidates.slice(0, 64),
        required_count: context.entries.filter(entry => entry.reason !== "legacy").length,
        omitted_count: delivery.omitted.length, legacy_candidate_count: context.legacy_candidates.length,
        gap_kinds: [...new Set(context.gaps.map(gap => gap.kind))],
      },
  };
  const t4 = performance.now();
  const timings_ms = { applicability: Math.round(t1-t0), delivery: Math.round(t2-t1), search: Math.round(t3-t2),
    rendering: Math.round(t4-t3), total: Math.round(t4-started), retries };
  return { packet: { ...packet, timings_ms, markdown, trace_id: null, search_result: result }, receipt };
}

export function suggestRunbooks(store: Store, query: string, limit = 8): Record<string, unknown> {
  const result = search(store, query, {
    limit: Math.max(limit * 3, 12),
    includeSources: false,
    record: false,
    mode: "runbook",
  });
  const candidates = result.pages
    .filter((page) => {
      const tags = new Set(page.tags.map((tag) => tag.toLocaleLowerCase()));
      return (
        ["operation-record", "procedure"].includes(page.page_type) ||
        ["runbook", "procedure", "operation", "排障", "操作"].some((tag) => tags.has(tag))
      );
    })
    .slice(0, limit);
  const database = store.connect();
  try {
    const rows = database
      .prepare("SELECT page_slug, outcome, COUNT(*) count FROM runbook_runs GROUP BY page_slug, outcome")
      .all() as Row[];
    const outcomes = new Map<string, Record<string, number>>();
    for (const row of rows) {
      const slug = text(row.page_slug);
      const value = outcomes.get(slug) ?? {};
      value[text(row.outcome)] = numberValue(row.count);
      outcomes.set(slug, value);
    }
    return {
      query,
      runbooks: candidates.map((page) => ({ ...page, outcomes: outcomes.get(page.slug) ?? {} })),
    };
  } finally {
    database.close();
  }
}

export function listRunbooks(store: Store, limit = 8): Record<string, unknown> {
  const database = store.connect();
  try {
    const boundedLimit = Math.max(1, Math.min(limit, 100));
    const rows = database
      .prepare(
        `SELECT p.*, COALESCE(pt.tier, 'hot') storage_tier, ${PAGE_FRESHNESS_SQL} freshness
         FROM pages p
         LEFT JOIN page_tiers pt ON pt.page_slug=p.slug
         WHERE p.page_type IN ('operation-record', 'procedure')
            OR lower(p.tags_json) LIKE '%"runbook"%'
            OR lower(p.tags_json) LIKE '%"procedure"%'
            OR lower(p.tags_json) LIKE '%"operation"%'
            OR p.tags_json LIKE '%排障%'
            OR p.tags_json LIKE '%操作%'
         ORDER BY CASE p.page_type WHEN 'procedure' THEN 0 WHEN 'operation-record' THEN 1 ELSE 2 END,
                  p.updated_at DESC, p.slug
         LIMIT ?`,
      )
      .all(boundedLimit) as Row[];
    const candidates = rows.map((row) => store.pageFromRow(row, 0, {}));
    const outcomes = new Map<string, Record<string, number>>();
    if (candidates.length > 0) {
      const placeholders = candidates.map(() => "?").join(",");
      const outcomeRows = database
        .prepare(
          `SELECT page_slug, outcome, COUNT(*) count FROM runbook_runs
           WHERE page_slug IN (${placeholders}) GROUP BY page_slug, outcome`,
        )
        .all(...candidates.map((page) => page.slug)) as Row[];
      for (const row of outcomeRows) {
        const slug = text(row.page_slug);
        const value = outcomes.get(slug) ?? {};
        value[text(row.outcome)] = numberValue(row.count);
        outcomes.set(slug, value);
      }
    }
    return {
      query: "",
      runbooks: candidates.map((page) => ({ ...page, outcomes: outcomes.get(page.slug) ?? {} })),
    };
  } finally {
    database.close();
  }
}

export function buildDigest(store: Store, days = 7): Record<string, unknown> {
  const database = store.connect();
  try {
    const since = cutoff(days);
    const pages = database
      .prepare(
        `SELECT slug, title, page_type, status, updated_at FROM pages
         WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 80`,
      )
      .all(since) as Row[];
    const freshness = database
      .prepare(
        `SELECT c.page_slug, c.text, f.status, f.reason, f.checked_at
         FROM claim_freshness f JOIN claims c ON c.id=f.claim_id
         WHERE c.superseded_at IS NULL AND f.status<>'fresh' ORDER BY f.checked_at DESC LIMIT 40`,
      )
      .all() as Row[];
    const outcomes = database
      .prepare(
        `SELECT r.*, p.title FROM runbook_runs r LEFT JOIN pages p ON p.slug=r.page_slug
         WHERE r.created_at >= ? ORDER BY r.created_at DESC LIMIT 40`,
      )
      .all(since) as Row[];
    const value = knowledgeValueReport(store, days);
    const digest = {
      period_days: Math.max(1, days),
      generated_at: new Date().toISOString(),
      new_or_updated_pages: pages.map((row) => ({
        slug: text(row.slug),
        title: text(row.title),
        page_type: text(row.page_type),
        status: text(row.status),
        updated_at: text(row.updated_at),
      })),
      knowledge_value: {
        query_count: value.query_count,
        no_result_count: value.no_result_count,
        useful_rate: value.useful_rate,
        reused_page_count: value.reused_page_count,
        top_pages: value.top_pages,
      },
      freshness_attention: freshness.map((row) => ({
        page_slug: text(row.page_slug),
        text: text(row.text),
        status: text(row.status),
        reason: text(row.reason),
        checked_at: text(row.checked_at),
      })),
      runbook_outcomes: outcomes.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, text(value)]))),
    };
    return { ...digest, markdown: digestMarkdown(digest) };
  } finally {
    database.close();
  }
}

function digestMarkdown(digest: {
  period_days: number;
  generated_at: string;
  new_or_updated_pages: Array<{ slug: string; title: string; status: string }>;
  knowledge_value: { query_count: number; no_result_count: number; useful_rate: number | null; reused_page_count: number };
  freshness_attention: Array<{ page_slug: string; status: string; reason: string }>;
}): string {
  const lines = [
    `# Business Wiki ${digest.period_days}-day digest`,
    "",
    `Generated: ${digest.generated_at}`,
    "",
    "## Knowledge changes",
  ];
  for (const page of digest.new_or_updated_pages.slice(0, 20)) {
    lines.push(`- ${page.title} (\`${page.slug}\`) — ${page.status}`);
  }
  if (digest.new_or_updated_pages.length === 0) lines.push("- No page changed in this period.");
  lines.push(
    "",
    "## Reuse signals",
    `- Queries: ${digest.knowledge_value.query_count}`,
    `- No-result queries: ${digest.knowledge_value.no_result_count}`,
    `- Reused pages: ${digest.knowledge_value.reused_page_count}`,
    `- Useful rate: ${String(digest.knowledge_value.useful_rate)}`,
    "",
    "## Freshness attention",
  );
  for (const item of digest.freshness_attention.slice(0, 20)) {
    lines.push(`- ${item.page_slug}: ${item.status} — ${item.reason}`);
  }
  if (digest.freshness_attention.length === 0) lines.push("- No stale code-backed claim detected.");
  return `${lines.join("\n").trim()}\n`;
}
