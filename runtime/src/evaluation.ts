import { queryOptions } from "./query-contract.js";
import { directPages, receiptObject } from "./query-usage.js";
import { readFileSync, statSync } from "node:fs";
import type { SQLInputValue } from "node:sqlite";

import type { SearchFilters, SearchResult, SearchMode } from "./contracts.js";
import { buildAnswerTemplate, evaluateAnswers, type RetrievedCase } from "./answer-evaluation.js";
import { structuralReport } from "./publisher.js";
import { buildSearchContext } from "./intelligence.js";
import { Store } from "./store.js";
import { atomicWrite, sha256, stableJson, utcNow } from "./util.js";

type Row = Record<string, SQLInputValue>;
type JsonObject = Record<string, unknown>;

const DEFAULT_GATES: JsonObject = {
  min_cases: 1,
  retrieval_hit_at_5: 0.9,
  retrieval_hit_at_10: 0.95,
  retrieval_top1_accuracy: 0.9,
  retrieval_max_rank_pass_rate: 0.9,
  retrieval_p95_ms: 300,
  min_claims: 1,
  claim_citation_coverage: 0.95,
  claim_evidence_resolvability: 0.95,
  all_claim_evidence_resolvable_rate: 0.95,
  page_citation_resolvability: 0.95,
  require_idempotence: true,
  require_health: true,
};

export interface GoldCase {
  id: string;
  query: string;
  expected_any: string[];
  expected_all: string[];
  expected_sources: string[];
  expected_top1: string | null;
  max_rank: number | null;
  relevance: Record<string, number>;
  filters: SearchFilters;
  mode?: SearchMode;
  subjects?: string[];
  actions?: string[];
  expected_empty: boolean;
  answerable: boolean;
}

interface GoldSuite {
  version: 1 | 2;
  name: string;
  retrieval_limit: number;
  gates: JsonObject;
  cases: GoldCase[];
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function evaluationScope(item: JsonObject) {
  const { filters, subjects, actions, mode } = queryOptions({
    query: item.query, filters: item.filters, subjects: item.subjects, actions: item.actions, mode: item.mode,
  });
  return {
    filters: filters ?? {},
    ...(mode === "auto" ? {} : { mode }),
    ...(subjects?.length ? { subjects } : {}),
    ...(actions?.length ? { actions } : {}),
  };
}

export function normalizeGold(value: unknown): GoldSuite {
  const payload = object(value);
  if ((payload.version !== 1 && payload.version !== 2) || !Array.isArray(payload.cases)) throw new Error("gold suite version must be 1 or 2 and cases must be an array");
  if (payload.cases.length > 500) throw new Error("gold suite cannot contain more than 500 cases");
  const retrievalLimit = Number(payload.retrieval_limit ?? 10);
  if (!Number.isInteger(retrievalLimit) || retrievalLimit < 1 || retrievalLimit > 10) throw new Error("retrieval_limit must be 1..10");
  const supplied = { ...object(payload.gates) };
  if (supplied.fully_supported_claim_rate !== undefined) {
    if (supplied.all_claim_evidence_resolvable_rate !== undefined && supplied.all_claim_evidence_resolvable_rate !== supplied.fully_supported_claim_rate) throw new Error("conflicting legacy/new evidence resolvability gates");
    supplied.all_claim_evidence_resolvable_rate = supplied.fully_supported_claim_rate;
    delete supplied.fully_supported_claim_rate;
  }
  const gates: JsonObject = { ...DEFAULT_GATES,
    retrieval_recall_at_10: payload.version === 2 ? 0.9 : 0,
    retrieval_mrr_at_10: payload.version === 2 ? 0.9 : 0,
    retrieval_ndcg_at_10: payload.version === 2 ? 0.8 : 0,
    retrieval_negative_false_positive_rate: payload.version === 2 ? 0.1 : 1,
    require_answer_evaluation: payload.version === 2,
    answer_review_coverage: 1, answer_faithfulness: 0.95, answer_citation_accuracy: 0.95,
    answer_correctness: 0.9, answer_abstention_accuracy: 0.9,
    ...supplied };
  for (const key of Object.keys(supplied)) if (![...Object.keys(DEFAULT_GATES), "retrieval_recall_at_10", "retrieval_mrr_at_10", "retrieval_ndcg_at_10", "retrieval_negative_false_positive_rate", "require_answer_evaluation", "answer_review_coverage", "answer_faithfulness", "answer_citation_accuracy", "answer_correctness", "answer_abstention_accuracy"].includes(key)) throw new Error(`unknown evaluation gate: ${key}`);
  for (const key of ["require_health", "require_idempotence", "require_answer_evaluation"]) if (typeof gates[key] !== "boolean") throw new Error(`${key} must be boolean`);
  for (const key of ["min_cases", "min_claims", "retrieval_p95_ms"]) {
    const value = Number(gates[key]);
    if (!Number.isFinite(value) || value < (key === "min_cases" ? 1 : 0) || (key !== "retrieval_p95_ms" && !Number.isInteger(value))) throw new Error(`invalid evaluation gate: ${key}`);
  }
  for (const name of ["retrieval_hit_at_5", "retrieval_hit_at_10", "retrieval_top1_accuracy", "retrieval_max_rank_pass_rate", "claim_citation_coverage", "claim_evidence_resolvability", "all_claim_evidence_resolvable_rate", "page_citation_resolvability", "retrieval_recall_at_10", "retrieval_mrr_at_10", "retrieval_ndcg_at_10", "retrieval_negative_false_positive_rate", "answer_review_coverage", "answer_faithfulness", "answer_citation_accuracy", "answer_correctness", "answer_abstention_accuracy"]) {
    const number = Number(gates[name]);
    if (!Number.isFinite(number) || number < 0 || number > 1) throw new Error(`${name} must be between 0 and 1`);
    gates[name] = number;
  }
  const seen = new Set<string>();
  const cases: GoldCase[] = payload.cases.map((raw, index) => {
    const item = object(raw);
    for (const key of ["expected_empty", "answerable"]) if (item[key] !== undefined && typeof item[key] !== "boolean") throw new Error(`${key} must be boolean`);
    const id = String(item.id ?? "").trim();
    const query = String(item.query ?? "").trim();
    if (!id || !query || query.length > 4000 || seen.has(id)) throw new Error(`invalid or duplicate gold case at index ${index}`);
    seen.add(id);
    const expectedAny = Array.isArray(item.expected_any) ? item.expected_any.map(String).filter(Boolean) : [];
    const expectedAll = Array.isArray(item.expected_all) ? item.expected_all.map(String).filter(Boolean) : [];
    const expectedSources = Array.isArray(item.expected_sources) ? item.expected_sources.map(String).filter(Boolean) : [];
    const relevance = Object.fromEntries(Object.entries(object(item.relevance)).map(([slug, grade]) => {
      if (!slug || !Number.isFinite(Number(grade)) || Number(grade) < 0 || Number(grade) > 3) throw new Error(`invalid relevance grade in ${id}`);
      return [slug, Number(grade)];
    }));
    for (const slug of [...expectedAny, ...expectedAll]) if (relevance[slug] === undefined) relevance[slug] = 1;
    const expectedEmpty = item.expected_empty === true;
    const answerable = item.answerable !== false;
    if (!expectedEmpty && answerable && !expectedSources.length && !Object.values(relevance).some(grade => grade > 0)) throw new Error(`case ${id} needs relevant pages, expected_sources, or an explicit negative label`);
    if (expectedEmpty && Object.values(relevance).some(grade => grade > 0)) throw new Error(`case ${id} cannot expect both empty and relevant results`);
    if (expectedEmpty && expectedSources.length) throw new Error(`case ${id} cannot expect both empty and source results`);
    const top1 = item.expected_top1 == null ? null : String(item.expected_top1);
    const maxRank = item.max_rank == null ? null : Number(item.max_rank);
    if (top1 && Number(relevance[top1] ?? 0) <= 0) throw new Error(`case ${id} expected_top1 must also be relevant`);
    if (maxRank !== null && (!Number.isInteger(maxRank) || maxRank < 1 || maxRank > 10)) throw new Error(`case ${id} max_rank must be 1..10`);
    return { id, query, expected_any: [...new Set(expectedAny)].sort(), expected_all: [...new Set(expectedAll)].sort(), expected_sources: [...new Set(expectedSources)].sort(), expected_top1: top1, max_rank: maxRank,
      relevance, ...evaluationScope(item), expected_empty: expectedEmpty, answerable };
  }).sort((left, right) => left.id.localeCompare(right.id));
  return { version: payload.version as 1 | 2, name: String(payload.name ?? "business-wiki-oss-offline-eval"), retrieval_limit: retrievalLimit, gates, cases };
}

function ratio(numerator: number, denominator: number): number {
  return denominator > 0 ? Number((numerator / denominator).toFixed(6)) : 0;
}

function percentile(values: number[], value: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(value * sorted.length) - 1)] ?? 0;
}

function retrieveCase(store: Store, { query, filters, subjects = [], actions = [], mode = "auto" }: GoldCase, limit: number) {
  return buildSearchContext(store, query, { limit, includeSources: true, record: false, filters, subjects, actions, mode });
}

function retrieval(store: Store, cases: GoldCase[], limit = 10): JsonObject {
  const details: JsonObject[] = [];
  const durations: number[] = [];
  let hit5 = 0;
  let hit10 = 0;
  let topCases = 0;
  let topHits = 0;
  let rankCases = 0;
  let rankHits = 0;
  let positiveCases = 0, negativeCases = 0, labelledCases = 0, falsePositives = 0, recall5 = 0, recall10 = 0, mrr = 0, ndcg = 0;
  let sourceCases = 0, sourceHits5 = 0, sourceHits10 = 0;
  for (const item of cases) {
    const result = retrieveCase(store, item, limit);
    const slugs = [...new Set(result.pages.map((page) => page.slug))].slice(0, 10);
    const sourceIds = result.sources.map(source => source.source_id);
    if (item.expected_sources.length) {
      sourceCases += 1;
      sourceHits5 += Number(item.expected_sources.some(id => sourceIds.slice(0, 5).includes(id)));
      sourceHits10 += Number(item.expected_sources.some(id => sourceIds.includes(id)));
    }
    const relevant = Object.keys(item.relevance).filter(slug => Number(item.relevance[slug]) > 0);
    const labelled = relevant.length > 0 || item.expected_empty;
    labelledCases += Number(labelled);
    const matched = (top: string[]): boolean => {
      const values = new Set(top);
      if (item.expected_empty) return values.size === 0;
      if (item.expected_any.length === 0 && item.expected_all.length === 0) return Object.entries(item.relevance).some(([slug, grade]) => grade > 0 && values.has(slug));
      return (item.expected_any.length === 0 || item.expected_any.some((slug) => values.has(slug))) && item.expected_all.every((slug) => values.has(slug));
    };
    const at5 = labelled ? matched(slugs.slice(0, 5)) : null;
    const at10 = labelled ? matched(slugs) : null;
    hit5 += Number(at5);
    hit10 += Number(at10);
    let top1: boolean | null = null;
    if (item.expected_top1) {
      topCases += 1;
      top1 = slugs[0] === item.expected_top1;
      topHits += Number(top1);
    }
    let rank: boolean | null = null;
    if (item.max_rank) {
      rankCases += 1;
      rank = matched(slugs.slice(0, item.max_rank));
      rankHits += Number(rank);
    }
    durations.push(result.timings_ms.total);
    const dcg = (grades: number[]): number => grades.reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);
    const r5 = relevant.length ? relevant.filter(slug => slugs.slice(0, 5).includes(slug)).length / relevant.length : null;
    const r10 = relevant.length ? relevant.filter(slug => slugs.includes(slug)).length / relevant.length : null;
    const first = slugs.findIndex(slug => Number(item.relevance[slug] ?? 0) > 0);
    const rr = first >= 0 ? 1 / (first + 1) : 0;
    const ideal = dcg(Object.values(item.relevance).sort((a, b) => b - a).slice(0, 10));
    const normalized = ideal ? dcg(slugs.map(slug => item.relevance[slug] ?? 0)) / ideal : null;
    if (relevant.length) { positiveCases += 1; recall5 += r5!; recall10 += r10!; mrr += rr; ndcg += normalized!; }
    if (item.expected_empty) { negativeCases += 1; falsePositives += Number(slugs.length > 0); }
    details.push({ id: item.id, query: item.query, slugs, source_ids: result.sources.map(source => source.source_id), filters: item.filters, hit_at_5: at5, hit_at_10: at10,
      recall_at_5: r5, recall_at_10: r10, reciprocal_rank_at_10: relevant.length ? rr : null, ndcg_at_10: normalized,
      top1_hit: top1, max_rank_hit: rank, query_plan: result.query_plan });
  }
  return {
    cases: cases.length,
    requested_limit: limit,
    hit_at_5: labelledCases ? ratio(hit5, labelledCases) : null,
    hit_at_10: labelledCases ? ratio(hit10, labelledCases) : null,
    top1_accuracy: topCases ? ratio(topHits, topCases) : null,
    max_rank_pass_rate: rankCases ? ratio(rankHits, rankCases) : null,
    recall_at_5: positiveCases ? ratio(recall5, positiveCases) : null,
    source_hit_at_5: sourceCases ? ratio(sourceHits5, sourceCases) : null,
    source_hit_at_10: sourceCases ? ratio(sourceHits10, sourceCases) : null,
    source_labelled_cases: sourceCases,
    recall_at_10: positiveCases ? ratio(recall10, positiveCases) : null,
    mrr_at_10: positiveCases ? ratio(mrr, positiveCases) : null,
    ndcg_at_10: positiveCases ? ratio(ndcg, positiveCases) : null,
    negative_query_false_positive_rate: negativeCases ? ratio(falsePositives, negativeCases) : null,
    denominators: { all_cases: cases.length, retrieval_labelled_cases: labelledCases, positive_retrieval_cases: positiveCases, expected_empty_cases: negativeCases,
      top1_cases: topCases, max_rank_cases: rankCases },
    latency: {
      count: durations.length,
      min_ms: durations.length ? Math.min(...durations) : 0,
      mean_ms: durations.length ? Number((durations.reduce((sum, value) => sum + value, 0) / durations.length).toFixed(3)) : 0,
      p50_ms: percentile(durations, 0.5),
      p95_ms: percentile(durations, 0.95),
      max_ms: Math.max(...durations, 0),
    },
    details,
  };
}

function evidence(store: Store): JsonObject {
  const pages = store.currentWikiPages();
  let claims = 0;
  let claimsWithCitations = 0;
  let claimsResolvable = 0;
  let claimsAllResolvable = 0;
  let pageReferences = 0;
  let pageResolvable = 0;
  for (const page of pages.values()) {
    for (const source of page.sources) {
      pageReferences += 1;
      if (store.evidenceExists(source.source_id)) pageResolvable += 1;
    }
    for (const claim of page.claims) {
      claims += 1;
      if (claim.evidence.length > 0) claimsWithCitations += 1;
      const resolved = claim.evidence.filter((item) => store.evidenceExists(item.source_id)).length;
      if (resolved > 0) claimsResolvable += 1;
      if (claim.evidence.length > 0 && resolved === claim.evidence.length) claimsAllResolvable += 1;
    }
  }
  return {
    pages: pages.size,
    claims,
    claim_citation_coverage: claims ? ratio(claimsWithCitations, claims) : null,
    claim_evidence_resolvability: claims ? ratio(claimsResolvable, claims) : null,
    all_claim_evidence_resolvable_rate: claims ? ratio(claimsAllResolvable, claims) : null,
    semantic_support: "not_assessed",
    deprecated_aliases: { fully_supported_claim_rate: "all_claim_evidence_resolvable_rate; checks source existence only, not semantic support" },
    page_citation_resolvability: pageReferences ? ratio(pageResolvable, pageReferences) : null,
  };
}

function idempotence(store: Store, cases: GoldCase[], limit = 10): JsonObject {
  const details = cases.map((item) => {
    const first = retrieveCase(store, item, limit);
    const second = retrieveCase(store, item, limit);
    const projection = (result: SearchResult): unknown => ({ pages: result.pages.map((page) => page.slug), sources: result.sources.map((source) => source.source_id), mode: result.mode, filters: result.filters });
    const passed = stableJson(projection(first)) === stableJson(projection(second));
    return { id: item.id, passed };
  });
  return { passed: details.every((item) => item.passed), details };
}

export function evaluate(store: Store, rawGold: unknown, rawAnswers?: unknown): Record<string, unknown> {
  const suite = normalizeGold(rawGold);
  const retrievalResult = retrieval(store, suite.cases, suite.retrieval_limit);
  const evidenceResult = evidence(store);
  const idempotenceResult = idempotence(store, suite.cases, suite.retrieval_limit);
  const structural = structuralReport(store, store.currentWikiPages());
  const latest = store.latestHealth("semantic");
  const health = structural.status === "healthy" && (!latest || latest.status === "healthy");
  const gates = suite.gates;
  const fingerprint = sha256(stableJson(suite));
  const answers = evaluateAnswers(store, suite.cases, retrievalResult.details as RetrievedCase[], fingerprint, rawAnswers);
  const metricPass = (value: unknown, gate: unknown): boolean => Number(gate) === 0 || (typeof value === "number" && value >= Number(gate));
  const checks = {
    minimum_cases: suite.cases.length >= Number(gates.min_cases),
    retrieval_hit_at_5: retrievalResult.hit_at_5 === null || Number(retrievalResult.hit_at_5) >= Number(gates.retrieval_hit_at_5),
    retrieval_hit_at_10: retrievalResult.hit_at_10 === null || Number(retrievalResult.hit_at_10) >= Number(gates.retrieval_hit_at_10),
    retrieval_source_hit_at_5: retrievalResult.source_hit_at_5 === null || metricPass(retrievalResult.source_hit_at_5, gates.retrieval_hit_at_5),
    retrieval_source_hit_at_10: retrievalResult.source_hit_at_10 === null || metricPass(retrievalResult.source_hit_at_10, gates.retrieval_hit_at_10),
    retrieval_top1_accuracy: retrievalResult.top1_accuracy === null || metricPass(retrievalResult.top1_accuracy, gates.retrieval_top1_accuracy),
    retrieval_max_rank_pass_rate: retrievalResult.max_rank_pass_rate === null || metricPass(retrievalResult.max_rank_pass_rate, gates.retrieval_max_rank_pass_rate),
    retrieval_p95_ms: Number((retrievalResult.latency as JsonObject).p95_ms) <= Number(gates.retrieval_p95_ms),
    minimum_claims: Number(evidenceResult.claims) >= Number(gates.min_claims),
    claim_citation_coverage: Number(evidenceResult.claim_citation_coverage) >= Number(gates.claim_citation_coverage),
    claim_evidence_resolvability: Number(evidenceResult.claim_evidence_resolvability) >= Number(gates.claim_evidence_resolvability),
    all_claim_evidence_resolvable_rate: Number(evidenceResult.all_claim_evidence_resolvable_rate) >= Number(gates.all_claim_evidence_resolvable_rate),
    retrieval_recall_at_10: retrievalResult.recall_at_10 === null || metricPass(retrievalResult.recall_at_10, gates.retrieval_recall_at_10),
    retrieval_mrr_at_10: retrievalResult.mrr_at_10 === null || metricPass(retrievalResult.mrr_at_10, gates.retrieval_mrr_at_10),
    retrieval_ndcg_at_10: retrievalResult.ndcg_at_10 === null || metricPass(retrievalResult.ndcg_at_10, gates.retrieval_ndcg_at_10),
    retrieval_negative_false_positive_rate: retrievalResult.negative_query_false_positive_rate === null || Number(retrievalResult.negative_query_false_positive_rate) <= Number(gates.retrieval_negative_false_positive_rate),
    answer_review_coverage: gates.require_answer_evaluation !== true || metricPass(answers.review_coverage, gates.answer_review_coverage),
    answer_faithfulness: gates.require_answer_evaluation !== true || metricPass(answers.faithfulness, gates.answer_faithfulness),
    answer_citation_accuracy: gates.require_answer_evaluation !== true || metricPass(answers.citation_accuracy, gates.answer_citation_accuracy),
    answer_correctness: gates.require_answer_evaluation !== true || metricPass(answers.correctness, gates.answer_correctness),
    answer_abstention_accuracy: gates.require_answer_evaluation !== true || metricPass(answers.abstention_accuracy, gates.answer_abstention_accuracy),
    page_citation_resolvability: Number(evidenceResult.page_citation_resolvability) >= Number(gates.page_citation_resolvability),
    idempotence: gates.require_idempotence !== true || idempotenceResult.passed === true,
    health: gates.require_health !== true || health,
  };
  return {
    format: 2,
    suite: { name: suite.name, cases: suite.cases.length, fingerprint },
    evaluated_at: utcNow(),
    passed: Object.values(checks).every(Boolean),
    checks,
    retrieval: retrievalResult,
    evidence: evidenceResult,
    answers,
    evaluation_scope: answers.status === "assessed" ? "retrieval-evidence-and-reviewed-answers" : "retrieval-and-evidence-only; answer evaluation incomplete",
    idempotence: idempotenceResult,
    health: { passed: health, structural, latest_semantic: latest },
  };
}

function readEvaluationJson(path: string): unknown {
  if (statSync(path).size > 8 * 1024 * 1024) throw new Error("evaluation input exceeds 8 MiB");
  return JSON.parse(readFileSync(path, "utf8"));
}

export function evaluateFile(store: Store, path: string, answersPath?: string): Record<string, unknown> {
  return evaluate(store, readEvaluationJson(path), answersPath ? readEvaluationJson(answersPath) : undefined);
}

export function answerTemplateFile(store: Store, path: string): Record<string, unknown> {
  const suite = normalizeGold(readEvaluationJson(path));
  const retrieved = retrieval(store, suite.cases, suite.retrieval_limit);
  return buildAnswerTemplate(store, suite.cases, retrieved.details as RetrievedCase[], sha256(stableJson(suite)));
}

export function goldCandidatesFromTraces(store: Store, days = 90): Record<string, unknown> {
  const cutoff = new Date(Date.now() - Math.max(1, days) * 86_400_000).toISOString();
  const database = store.connect();
  let rows: Row[];
  try {
    rows = database
      .prepare(
        `SELECT q.*,f.rating,f.note
         FROM query_log q JOIN query_feedback f ON f.query_id=q.id
         WHERE q.created_at>=? AND f.rating='useful' AND f.rowid=(
           SELECT rowid FROM query_feedback WHERE query_id=q.id AND source!='hook-auto'
           ORDER BY created_at DESC,rowid DESC LIMIT 1)
         ORDER BY q.created_at DESC,q.rowid DESC`,
      )
      .all(cutoff) as Row[];
  } finally {
    database.close();
  }
  const seen = new Set<string>();
  const cases: JsonObject[] = [];
  for (const row of rows) {
    const query = String(row.query).trim();
    const trace = receiptObject(row.context_json);
    if (!query || query.length > 4000 || trace.continuation || trace.project_ambiguous) continue;
    const shown = trace.shown_pages;
    const slugs = directPages(row).filter(slug => !Array.isArray(shown) || shown.includes(slug));
    if (slugs.length === 0) continue;
    // Keep explicit selections, but never copy private working paths or a
    // full trace into a portable evaluation suite.
    let scope;
    try {
      scope = evaluationScope({ ...object(trace.replay), query, mode: row.mode, filters: JSON.parse(String(row.filters_json ?? "{}")) });
    } catch { continue; }
    const key = stableJson([query.toLocaleLowerCase(), scope]);
    if (seen.has(key)) continue;
    seen.add(key);
    cases.push({
      id: `trace-${sha256(key).slice(0, 16)}`,
      query, ...scope,
      expected_any: [...new Set(slugs)].slice(0, 10),
      expected_all: [],
      expected_top1: slugs[0],
      max_rank: 5,
      trace_id: String(row.id),
      review_note: String(row.note ?? ""),
    });
    if (cases.length === 500) break;
  }
  return {
    version: 1,
    name: `business-wiki-oss-trace-candidates-${utcNow().slice(0, 10)}`,
    review_required: true,
    generated_from: { useful_query_traces: rows.length, days },
    gates: DEFAULT_GATES,
    cases,
  };
}

export function writeEvaluation(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`, 0o600);
}
