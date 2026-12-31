import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import type { PageRecord, QueryPlan, SearchFilters, SearchMode, WikiPage } from "./contracts.js";
import { Store } from "./store.js";
import { searchTokens, sha256, stableJson, utcNow } from "./util.js";
import { pageFilterSql } from "./retrieval-filter.js";

const MODEL = "business-wiki-local-semantic-v1";
const DIMENSION = 384;
const VECTOR_CACHE = new Map<string, Float32Array>();

const CONCEPT_GROUPS = [
  ["发布", "上线", "发版", "release", "deploy", "deployment"],
  ["故障", "异常", "错误", "失败", "incident", "error", "failure"],
  ["排查", "诊断", "定位", "debug", "diagnose", "troubleshoot"],
  ["回滚", "恢复", "rollback", "restore", "recovery"],
  ["权限", "鉴权", "认证", "permission", "authorization", "authentication", "auth"],
  ["接口", "api", "endpoint", "contract"],
  ["配置", "设置", "config", "configuration", "setting"],
  ["代码", "仓库", "分支", "commit", "repository", "branch", "source"],
  ["会议", "纪要", "妙记", "meeting", "minutes", "transcript"],
  ["文档", "知识", "wiki", "document", "knowledge", "memory"],
] as const;

const CANONICAL = new Map<string, string>();
for (const [index, group] of CONCEPT_GROUPS.entries()) for (const token of group) CANONICAL.set(token, `concept:${index}`);

function fnv1a(value: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  const bytes = Buffer.from(value, "utf8");
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function addFeature(vector: Float32Array, feature: string, weight: number): void {
  const hash = fnv1a(feature);
  const index = hash % vector.length;
  const sign = (fnv1a(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1;
  vector[index] = (vector[index] ?? 0) + sign * weight;
}

function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm === 0) return vector;
  for (let index = 0; index < vector.length; index += 1) vector[index] = (vector[index] ?? 0) / norm;
  return vector;
}

function configuredSynonyms(store: Store): Map<string, string> {
  const result = new Map(CANONICAL);
  const retrieval = store.config.retrieval as Record<string, unknown> | undefined;
  const groups = retrieval?.synonyms;
  if (groups && typeof groups === "object" && !Array.isArray(groups)) {
    for (const [canonical, values] of Object.entries(groups as Record<string, unknown>)) {
      result.set(canonical.toLocaleLowerCase(), `config:${canonical.toLocaleLowerCase()}`);
      if (Array.isArray(values)) for (const value of values) result.set(String(value).toLocaleLowerCase(), `config:${canonical.toLocaleLowerCase()}`);
    }
  }
  return result;
}

/** One immutable vocabulary per ranking or index pass. A subsequent call
 * picks up edits to the configuration, including in-place synonym changes. */
export function createEmbedder(store: Store) {
  const synonyms = configuredSynonyms(store);
  const model = modelFingerprint(synonyms);
  return { model, embed: (text: string) => embedWith(synonyms, model, text) };
}

export function embedText(store: Store, value: string): Float32Array {
  return createEmbedder(store).embed(value);
}

function embedWith(synonyms: ReadonlyMap<string, string>, model: string, value: string): Float32Array {
  const cacheKey = sha256(`${model}\u0000${value}`);
  const cached = VECTOR_CACHE.get(cacheKey);
  if (cached) return cached;
  const vector = new Float32Array(DIMENSION);
  const tokens = searchTokens(value.slice(0, 120_000)).slice(0, 12_000);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    const lengthPenalty = token.length > 16 ? 0.6 : token.length <= 2 ? 0.9 : 1;
    addFeature(vector, `token:${token}`, lengthPenalty);
    const concept = synonyms.get(token.toLocaleLowerCase());
    if (concept) addFeature(vector, concept, 2.4);
    const next = tokens[index + 1];
    if (next) addFeature(vector, `pair:${token}\u0000${next}`, 0.45);
    if (/^[a-z0-9_.:/-]+$/i.test(token)) {
      const padded = `^${token}$`;
      for (let offset = 0; offset < padded.length - 2; offset += 1) addFeature(vector, `char:${padded.slice(offset, offset + 3)}`, 0.2);
    }
  }
  const normalized = normalize(vector);
  if (VECTOR_CACHE.size >= 2_000) VECTOR_CACHE.delete(VECTOR_CACHE.keys().next().value ?? "");
  VECTOR_CACHE.set(cacheKey, normalized);
  return normalized;
}

/** Fingerprint the actual representation, including normalized synonym overrides. */
export function semanticModel(store: Store): string {
  return modelFingerprint(configuredSynonyms(store));
}

function modelFingerprint(vocabulary: ReadonlyMap<string, string>): string {
  const synonyms = [...vocabulary].sort(([left], [right]) => left.localeCompare(right));
  return `${MODEL}:${sha256(stableJson({ algorithm: "feature-hash-v2", dimension: DIMENSION, synonyms })).slice(0, 24)}`;
}

export function cosine(left: Float32Array, right: Float32Array): number {
  const length = Math.min(left.length, right.length);
  let sum = 0;
  for (let index = 0; index < length; index += 1) sum += (left[index] ?? 0) * (right[index] ?? 0);
  return sum;
}

function pageText(page: WikiPage): string {
  return [
    page.title,
    page.aliases.join(" "),
    page.summary,
    page.body,
    page.claims.map((claim) => claim.text).join("\n"),
    page.tags.join(" "),
    page.validity_scope,
  ].join("\n");
}

function vectorBytes(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength));
}

function bytesVector(value: SQLInputValue): Float32Array | null {
  if (!(value instanceof Uint8Array) || value.byteLength !== DIMENSION * 4) return null;
  const copy = value.slice();
  return new Float32Array(copy.buffer, copy.byteOffset, DIMENSION);
}

export function ensureSemanticIndex(store: Store): Record<string, unknown> {
  if (store.readOnly) throw new Error("semantic indexing requires a writable Store");
  const pages = store.currentWikiPages();
  const database = store.connect();
  const { model, embed } = createEmbedder(store);
  let inserted = 0;
  let unchanged = 0;
  let removed = 0;
  try {
    database.exec("BEGIN IMMEDIATE");
    const existingRows = database.prepare("SELECT page_slug,content_hash FROM page_embeddings WHERE model=?").all(model) as Array<Record<string, SQLInputValue>>;
    const existing = new Map(existingRows.map((row) => [String(row.page_slug), String(row.content_hash)]));
    const upsert = database.prepare(
      `INSERT INTO page_embeddings(page_slug,model,dimension,vector,content_hash,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(page_slug,model) DO UPDATE SET
         dimension=excluded.dimension,vector=excluded.vector,content_hash=excluded.content_hash,updated_at=excluded.updated_at`,
    );
    for (const [slug, page] of pages) {
      if (existing.get(slug) === page.content_hash) {
        unchanged += 1;
        continue;
      }
      const vector = embed(pageText(page));
      upsert.run(slug, model, DIMENSION, vectorBytes(vector), page.content_hash ?? "", utcNow());
      inserted += 1;
    }
    const current = new Set(pages.keys());
    for (const slug of existing.keys()) {
      if (!current.has(slug)) {
        database.prepare("DELETE FROM page_embeddings WHERE page_slug=? AND model=?").run(slug, model);
        removed += 1;
      }
    }
    database.prepare("DELETE FROM page_embeddings WHERE (model=? OR model LIKE ?) AND model<>?").run(MODEL, `${MODEL}:%`, model);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    throw error;
  } finally {
    store.release(database);
  }
  return { model, dimension: DIMENSION, indexed: inserted, unchanged, removed, pages: pages.size };
}

function intent(query: string, mode: SearchMode): QueryPlan["intent"] {
  const normalized = query.toLocaleLowerCase();
  if (mode === "temporal" || /(最近|过去|什么时候|时间线|latest|recent|when)/i.test(normalized)) return "temporal";
  if (mode === "runbook" || /(如何|怎么|步骤|排查|修复|操作|how|procedure|runbook|troubleshoot)/i.test(normalized)) return "procedure";
  if (/(代码|函数|类|仓库|分支|commit|file|function|class|repository|code)/i.test(normalized)) return "code";
  if (mode === "related" || /(相关|类似|为什么|关系|compare|related|similar|why)/i.test(normalized)) return "exploratory";
  return "factual";
}

export function planQuery(store: Store, query: string, mode: SearchMode = "auto", filters: SearchFilters = {}): QueryPlan {
  const selectedIntent = intent(query, mode);
  const synonyms = configuredSynonyms(store);
  const original = searchTokens(query).slice(0, 32);
  const expanded: string[] = [];
  for (const token of original) {
    expanded.push(token);
    const concept = synonyms.get(token.toLocaleLowerCase());
    if (!concept) continue;
    for (const [candidate, candidateConcept] of synonyms) if (candidateConcept === concept) expanded.push(candidate);
  }
  const preferred: string[] = [];
  if (selectedIntent === "procedure") preferred.push("procedure", "operation-record", "checklist", "incident");
  if (selectedIntent === "code") preferred.push("component", "api-contract", "flow", "project-context");
  if (selectedIntent === "temporal") preferred.push("decision", "incident", "operation-record", "project-context");
  const plan: QueryPlan = {
    version: "planner-v1",
    intent: selectedIntent,
    original_query: query,
    lexical_terms: [...new Set(expanded)].slice(0, 64),
    semantic_query: [query, ...Object.values(filters)].filter(Boolean).join(" "),
    preferred_page_types: preferred,
    graph_depth: selectedIntent === "exploratory" ? 2 : mode === "exact" ? 0 : 1,
    recency_weight: selectedIntent === "temporal" ? 1 : 0.15,
    diversity: selectedIntent === "exploratory" ? 0.35 : 0.15,
    explanation: [
      `intent=${selectedIntent}`,
      `expanded_terms=${Math.max(0, new Set(expanded).size - original.length)}`,
      `graph_depth=${selectedIntent === "exploratory" ? 2 : mode === "exact" ? 0 : 1}`,
    ],
  };
  if (!store.readOnly) {
    const database = store.connect();
    try {
      try {
        database
          .prepare("INSERT INTO query_plans(id,query_hash,planner_version,plan_json,created_at) VALUES(?,?,?,?,?)")
          .run(`plan-${randomUUID().replaceAll("-", "")}`, sha256(stableJson({ query, mode, filters })), plan.version, stableJson(plan), utcNow());
      } catch (error) {
        if (!String(error).includes("no such table")) throw error;
      }
    } finally {
      store.release(database);
    }
  }
  return plan;
}

export interface SemanticCandidate {
  page: PageRecord;
  cosine: number;
}

const candidatesPerResult = 20;

export function semanticCandidateWindow(configured: unknown, resultLimit: number): number {
  const value = Number(configured ?? 800);
  const requested = Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 800;
  return Math.min(2_000, Math.max(Math.max(1, Math.trunc(resultLimit)) * candidatesPerResult, requested));
}

// Give a short answer the same ranking pool as the default brief without
// expanding the configured index scan or narrowing a larger request.
export function pageRankingLimit(configured: unknown, limit: number): number {
  const available = Math.floor(semanticCandidateWindow(configured, limit) / candidatesPerResult);
  return Math.max(limit, Math.min(12, available));
}

function semanticFtsQuery(terms: string[]): string {
  const tokens = terms.filter(Boolean).slice(0, 64);
  if (tokens.length === 0) return '""';
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}

export function semanticCandidates(store: Store, plan: QueryPlan, limit: number,
  options: { filters?: SearchFilters; includeEphemeral?: boolean; filter?: ReturnType<typeof pageFilterSql> } = {}): SemanticCandidate[] {
  const candidateLimit = semanticCandidateWindow(store.config.retrieval?.semantic_candidate_limit, limit);
  const database = store.connect();
  let rows: Array<Record<string, SQLInputValue>> = [];
  try {
    const filter = options.filter ?? pageFilterSql(database, store.config, options.filters ?? {}, store.projectFilter(options.filters?.project), options.includeEphemeral, store.asOf);
    try {
      rows = database
        .prepare(
          `SELECT e.page_slug,e.vector
           FROM pages_fts
           JOIN pages p ON p.slug=pages_fts.slug
           JOIN page_embeddings e ON e.page_slug=p.slug AND e.content_hash=p.content_hash
           WHERE pages_fts MATCH ? AND e.model=? AND e.dimension=? AND ${filter.sql}
           ORDER BY bm25(pages_fts, 0.0, 5.0, 3.0, 1.0, 1.0, 0.5)
           LIMIT ?`,
        )
        .all(semanticFtsQuery(plan.lexical_terms), semanticModel(store), DIMENSION, ...filter.values, candidateLimit) as Array<Record<string, SQLInputValue>>;
    } catch (error) {
      if (!String(error).includes("no such table")) throw error;
    }
  } finally {
    store.release(database);
  }
  return scoreSemanticRows(store, plan, limit, rows);
}

function scoreSemanticRows(store: Store, plan: QueryPlan, limit: number, rows: Array<Record<string, SQLInputValue>>): SemanticCandidate[] {
  const queryVector = embedText(store, plan.semantic_query);
  const scores: Array<{ slug: string; cosine: number }> = [];
  for (const row of rows) {
    const vector = row.vector === undefined ? null : bytesVector(row.vector);
    if (vector) scores.push({ slug: String(row.page_slug), cosine: cosine(queryVector, vector) });
  }
  const selected = scores
    .sort((left, right) => right.cosine - left.cosine)
    .slice(0, Math.max(limit * 4, 20));
  const pageRecords = store.pageRecordsBySlugs(selected.map((candidate) => candidate.slug));
  return selected.flatMap((candidate) => {
    const page = pageRecords.get(candidate.slug);
    return page ? [{ page, cosine: candidate.cosine }] : [];
  });
}

interface LexicalRank { slug: string; rank: number }

/** Reuse BM25 only when both match expressions and all filters agree.
 * A lexical hit need not have an embedding. A hole in a full window can
 * move another vector into range, so repeat the independent semantic query
 * (which applies the model/hash constraints before its own limit) then. */
export function pageCandidates(
  store: Store, db: DatabaseSync, plan: QueryPlan, limit: number, match: string, filter: ReturnType<typeof pageFilterSql>,
): { ranks: LexicalRank[]; semantic: SemanticCandidate[] } {
  const ranked = `SELECT p.slug page_slug,p.content_hash,bm25(pages_fts,0.0,5.0,3.0,1.0,1.0,0.5) rank,
      pages_fts.rowid ordinal FROM pages_fts JOIN pages p ON p.slug=pages_fts.slug
      WHERE pages_fts MATCH ? AND ${filter.sql} ORDER BY rank,ordinal LIMIT ?`;
  const lexicalLimit = limit * 4;
  const ranks = (rows: Array<Record<string, SQLInputValue>>): LexicalRank[] =>
    rows.slice(0, lexicalLimit).map(row => ({ slug: String(row.page_slug), rank: Number(row.rank) }));
  const independent = () => semanticCandidates(store, plan, limit, { filter });
  if (match === semanticFtsQuery(plan.lexical_terms)) {
    const size = semanticCandidateWindow(store.config.retrieval?.semantic_candidate_limit, limit);
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_embeddings'").get();
    if (table) {
      const rows = db.prepare(`WITH ranked_hits AS MATERIALIZED (${ranked})
        SELECT w.page_slug,w.rank,e.vector FROM ranked_hits w
        LEFT JOIN page_embeddings e ON e.page_slug=w.page_slug AND e.content_hash=w.content_hash
          AND e.model=? AND e.dimension=?
        ORDER BY w.rank,w.ordinal`).all(match, ...filter.values, size, semanticModel(store), DIMENSION);
      const sparse = rows.length === size && rows.some(row => row.vector === null);
      return { ranks: ranks(rows), semantic: sparse ? independent() : scoreSemanticRows(store, plan, limit, rows) };
    }
  }
  return { ranks: ranks(db.prepare(ranked).all(match, ...filter.values, lexicalLimit)), semantic: independent() };
}

export function mmrSelect(
  candidates: PageRecord[], vectors: Map<string, Float32Array>, queryScores: Map<string, number>,
  limit: number, diversity: number, penalty = 1, priority?: ReadonlyMap<string, number>, afterFirst?: string,
): PageRecord[] {
  const selected: PageRecord[] = [];
  const maxOverlap = new Map<string, number>();
  const remaining = new Map(candidates.map((page) => [page.slug, page]));
  while (selected.length < limit && remaining.size > 0) {
    let best: PageRecord | null = null;
    let bestScore = -Infinity;
    let bestPriority = -Infinity;
    for (const page of remaining.values()) {
      const prior = selected.at(-1);
      const priorVector = prior && vectors.get(prior.slug);
      const vector = vectors.get(page.slug);
      const redundancy = Math.max(maxOverlap.get(page.slug) ?? 0, priorVector && vector ? cosine(vector, priorVector) : 0);
      maxOverlap.set(page.slug, redundancy);
      const score = (queryScores.get(page.slug) ?? page.score) * (1 - diversity) - redundancy * diversity * penalty;
      const tier = priority?.get(page.slug) ?? (selected.length && page.slug === afterFirst ? 1 : 0);
      if (tier > bestPriority || (tier === bestPriority && score > bestScore)) {
        best = page;
        bestScore = score;
        bestPriority = tier;
      }
    }
    if (!best) break;
    selected.push(best);
    remaining.delete(best.slug);
  }
  return selected;
}
