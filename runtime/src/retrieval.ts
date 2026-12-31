import { performance } from "node:perf_hooks";
import type { SQLInputValue } from "node:sqlite";

import type {
  KnowledgeApplicability,
  PageRecord,
  SearchFilters,
  SearchMode,
  SearchResult,
  SourceResult,
} from "./contracts.js";
import { compareEvidence } from "./claim-support.js";
import { Store } from "./store.js";
import { cosine, createEmbedder, mmrSelect, pageCandidates, pageRankingLimit, planQuery } from "./semantic.js";
import { matchesPageFilters, pageFilterSql, versionMatches } from "./retrieval-filter.js";
import { filteredEvidenceSql, PAGE_FRESHNESS_SQL, verifiedForUse } from "./page-evidence.js";
import { subjectContains } from "./context-identity.js";
import { contextMetadata, excludesActions } from "./context-metadata.js";
import type { TaskContext } from "./task-context.js";
import { queryIdentifiers, sourcePassages } from "./source-passages.js";
import { namedPages, namedSources, titleCitations, wholeTitle } from "./source-title.js";
import { sha256, stableJson } from "./util.js";

type Row = Record<string, SQLInputValue>;

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

export function searchTokens(value: string): string[] {
  const normalized = normalize(value);
  // The lexical scorer uses the first 64 distinct terms, with identifiers
  // before Han sequences. Stop only when that existing window is full.
  const results = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9]+(?:[._/-][a-z0-9]+)*/g)) {
    const token = match[0];
    if (results.add(token).size === 64) return [...results];
    for (const part of token.split(/[._/-]+/)) {
      if (part.length > 1 && results.add(part).size === 64) return [...results];
    }
  }
  for (const match of normalized.matchAll(/[\p{Script=Han}]+/gu)) {
    const sequence = match[0];
    if (sequence.length <= 4 && results.add(sequence).size === 64) return [...results];
    for (let index = 0; index < sequence.length - 1; index += 1) {
      if (results.add(sequence.slice(index, index + 2)).size === 64) return [...results];
    }
  }
  return [...results];
}

function ftsQuery(query: string, plannedTerms?: string[]): string {
  const tokens = (plannedTerms && plannedTerms.length > 0 ? plannedTerms : searchTokens(query)).slice(0, 24);
  if (tokens.length === 0) return '""';
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}

function tokenWeight(token: string): number {
  if (/^[\x00-\x7F]+$/.test(token)) return 3;
  return token.length > 2 ? 2 : 1;
}

function overlapScorer(query: string, terms: string[]): (value: string) => number {
  if (!terms.length) {
    const needle = normalize(query);
    return value => normalize(value).includes(needle) ? 1 : 0;
  }
  const weights = new Map(terms.map(term => [term, tokenWeight(term)]));
  const denominator = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
  return value => {
    let numerator = 0;
    for (const term of searchTokens(value)) numerator += weights.get(term) ?? 0;
    return numerator / denominator;
  };
}

function boundedBm25(rank: number): number {
  const raw = Math.max(0, -rank);
  return raw / (1 + raw);
}

function retentionVisible(retention: string, retentionUntil: string, now: number): boolean {
  if (retention !== "ephemeral") return true;
  const expires = Date.parse(retentionUntil);
  return Number.isFinite(expires) && expires > now;
}

export function matchesFilters(store: Store, page: PageRecord, filters: SearchFilters, project = store.projectFilter(filters.project)): boolean {
  return matchesPageFilters(store.config, page, filters, project);
}

export interface SearchOptions {
  limit?: number;
  includeSources?: boolean;
  includeEphemeral?: boolean;
  filters?: SearchFilters;
  mode?: SearchMode;
  record?: boolean;
  frontend?: string;
  cwd?: string;
  contextChars?: number;
  /** Already resolved in the same read transaction as keyword search. */
  task?: TaskContext;
  explicitSubject?: boolean;
}

/** Keep scope and operation separate from textual similarity. Keywords can
 * match a namesake or an obsolete instruction more closely than its successor. */
function taskRanking(task: TaskContext) {
  const actions = new Set(task.actions);
  const replacements = new Map<string, string>();
  const conflicts = new Set<string>();
  const matches = (app: ReturnType<typeof contextMetadata>) => {
    const subject = task.targets.some(id => app?.subjects.some(s => subjectContains(s.id, id) || subjectContains(id, s.id))
      && !app.excluded_subjects.some(scope => subjectContains(scope, id)));
    const action = app?.actions.some(a => actions.has(a.id) && !app.excluded_actions.includes(a.id));
    return { subject, action };
  };
  const seeds: string[] = [];
  const excluded = (app: KnowledgeApplicability, subject: boolean) =>
    (!subject && task.targets.some(id => app.excluded_subjects.some(scope => subjectContains(scope, id)))) ||
    (task.action_resolution === "explicit" && excludesActions(app, task.actions));
  const ambiguous = task.gaps.some(g => ["ambiguous_subject", "unknown_subject", "subject_differs_from_cwd"].includes(g.kind));
  const rememberSuccessor = (previous: string, page: PageRecord) => {
    const known = replacements.get(previous);
    if (known && known !== page.slug) {
      conflicts.add(known);
      conflicts.add(page.slug);
      conflicts.add(previous);
    } else replacements.set(previous, page.slug);
  };
  for (const gap of task.gaps) if (gap.kind === "known_conflict" || gap.kind === "conflicting_successors") {
    for (const slug of gap.pages) conflicts.add(slug);
  }
  for (const { page, reason } of task.entries) {
    const app = contextMetadata(page.applicability);
    if (!app || reason === "legacy" || conflicts.has(page.slug)) continue;
    if (verifiedForUse(page)) for (const previous of app.supersedes) rememberSuccessor(previous, page);
    if (ambiguous || !actions.size || reason !== "required" || seeds.length >= 12) continue;
    const { subject, action } = matches(app);
    if (subject && action) seeds.push(page.slug);
  }
  function optionalRelations(pages: PageRecord[]) {
    // Optional matches are outside the required graph. Only consider
    // relations among the actual filtered candidates in this task.
    const candidates = new Set(pages.map(p => p.slug));
    for (const page of pages) {
      const app = contextMetadata(page.applicability);
      if (!app || app.required || !(app.supersedes.length || app.conflicts.length)) continue;
      const { subject, action } = matches(app);
      if (ambiguous || excluded(app, subject) || (task.targets.length && !subject) || (actions.size && app.actions.length && !action)) continue;
      for (const target of app.conflicts) if (candidates.has(target)) {
        conflicts.add(page.slug);
        conflicts.add(target);
      }
      if (verifiedForUse(page)) for (const previous of app.supersedes) {
        if (candidates.has(previous)) rememberSuccessor(previous, page);
      }
    }
  }
  function apply(page: PageRecord) {
    const app = contextMetadata(page.applicability);
    const { subject, action } = matches(app);
    const successor = replacements.get(page.slug);
    if (conflicts.has(page.slug)) page.review = { kind: "conflict" };
    else if (successor) page.review = { kind: "superseded", related: [successor] };
    else if (app && excluded(app, subject)) page.review = { kind: "other_scope" };
    else if (ambiguous && app?.subjects.length) page.review = { kind: "ambiguous" };
    else if (task.targets.length && !subject && app?.subjects.length &&
        !app.subjects.some(s => task.subjects.includes(s.id))) page.review = { kind: "other_scope" };
    if (page.review) {
      page.score -= page.review.kind === "superseded" ? 32 : 8;
      return;
    }
    if (subject) {
      page.retrieval_signals.scope = "target";
      page.score += 8;
      if (action) {
        page.retrieval_signals.action = "matched";
        page.score += 10;
      }
    }
  }
  function permitsNameMatch(page: PageRecord, requireSubject: boolean) {
    const app = contextMetadata(page.applicability);
    if (!app) return !requireSubject;
    const { subject, action } = matches(app);
    return (!requireSubject || subject) && !excluded(app, subject) &&
      (task.action_resolution !== "explicit" || !app.actions.length || action);
  }
  return { seeds, optionalRelations, apply, permitsNameMatch };
}

export function search(store: Store, query: string, options: SearchOptions = {}): SearchResult {
  const result = store.readSnapshot(view => readSearch(view, query, options));
  if (options.record) {
    result.trace_id = store.recordQuery({
      query, generation: result.current_generation, mode: result.mode, filters: result.filters,
      resultSlugs: result.pages.map(page => page.slug), sourceIds: result.sources.map(source => source.source_id),
      durationMs: result.duration_ms, ...(result.query_plan ? { plan: result.query_plan } : {}),
      ...(result.project_choices ? { taskContext: { receipt_version: 2, project_ambiguous: true, direct_pages: [] } } : {}),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.frontend === undefined ? {} : { frontend: options.frontend }),
      ...(options.contextChars === undefined ? {} : { contextChars: options.contextChars }),
    });
  }
  return result;
}

function readSearch(store: Store, query: string, options: SearchOptions): SearchResult {
  const started = performance.now();
  const limit = Math.max(1, Math.min(options.limit ?? store.config.retrieval?.default_limit ?? 5, 30));
  const includeSources = options.includeSources ?? true;
  const includeEphemeral = options.includeEphemeral ?? false;
  const filters = options.filters ?? {};
  const mode = options.mode ?? "auto";
  const project = store.projectFilter(filters.project, options.cwd);
  if (project && project.choices.length > 1) {
    return {
      query, mode, filters, project_choices: project.choices, pages: [], sources: [],
      current_generation: store.getState("current_generation"), trace_id: null,
      duration_ms: Number((performance.now() - started).toFixed(3)),
    };
  }
  const plan = planQuery(store, query, mode, filters);
  const ranking = options.task && taskRanking(options.task);
  const tokens = searchTokens(query);
  const overlap = overlapScorer(query, tokens);
  const database = store.connect();
  const pages: PageRecord[] = [];
  const sources: SourceResult[] = [];
  const priority = new Map<string, number>();
  const literal = wholeTitle(query);
  try {
    const filter = pageFilterSql(database, store.config, filters, project, includeEphemeral, store.asOf);
    const rankingLimit = pageRankingLimit(store.config.retrieval?.semantic_candidate_limit, limit);
    const { ranks, semantic } = pageCandidates(store, database, plan, rankingLimit, ftsQuery(query, plan.lexical_terms), filter);
    const ranked = new Set(ranks.map(row => row.slug));
    for (const slug of namedPages(database, literal, filter)) {
      if (!ranked.has(slug)) ranks.push({ slug, rank: 0 });
    }
    // Only project bodies, claims and freshness for the winning lexical rows.
    // Preserve FTS order (including ties) and the full floating-point rank.
    const rows = database
      .prepare(
        `SELECT p.*,
           COALESCE((SELECT group_concat(c.text, ' ') FROM claims c WHERE c.page_slug=p.slug), '') claim_text,
           COALESCE(pt.tier, 'hot') storage_tier,
           ${PAGE_FRESHNESS_SQL} freshness,
           hit.key rank_index
         FROM json_each(?) hit
         JOIN pages p ON p.slug=hit.value
         LEFT JOIN page_tiers pt ON pt.page_slug=p.slug
         ORDER BY hit.key`,
      )
      .all(JSON.stringify(ranks.map(row => row.slug))) as Row[];
    const semanticBySlug = new Map(semantic.map((candidate) => [candidate.page.slug, candidate.cosine]));
    const seen = new Set<string>();
    for (const row of rows) {
      const slug = text(row.slug);
      if (seen.has(slug)) continue;
      const page = store.pageFromRow(row, 0, {});
      if (!includeEphemeral && !retentionVisible(page.retention, page.retention_until, store.asOf)) continue;
      const claimText = text(row.claim_text);
      const aliases = page.aliases.join(" ");
      const sourceLocators = page.sources.map((source) => text(source.locator)).join(" ");
      const lexical = overlap(
        [page.title, aliases, page.summary, page.body, claimText, page.tags.join(" "), sourceLocators].join("\n"),
      );
      const semanticScore = semanticBySlug.get(slug) ?? 0;
      const preferredType = plan.preferred_page_types.includes(page.page_type) ? 0.75 : 0;
      const score =
        boundedBm25(ranks[Number(row.rank_index)]!.rank) * 0.5 +
        lexical * 2 +
        overlap(page.summary) * 5 +
        overlap(page.title) * 8 +
        overlap(aliases) * 8 +
        overlap(claimText) * 10 +
        overlap(sourceLocators) * 5 +
        overlap(slug.replaceAll("-", " ")) * 5 +
        ({ hot: 0.2, warm: 0.05, cold: -0.2 }[page.storage_tier] ?? 0) +
        ({ fresh: 0.4, unknown: 0, stale: -5 }[page.freshness] ?? 0) +
        semanticScore * 8 +
        preferredType;
      page.score = score;
      page.retrieval_signals = { lexical, semantic: semanticScore, planner_intent: plan.intent };
      if (matchesFilters(store, page, filters, project)) {
        pages.push(page);
        seen.add(slug);
      }
    }

    for (const candidate of semantic) {
      const page = candidate.page;
      if (seen.has(page.slug) || candidate.cosine < 0.08) continue;
      if (!includeEphemeral && !retentionVisible(page.retention, page.retention_until, store.asOf)) continue;
      page.score =
        candidate.cosine * 8 +
        (plan.preferred_page_types.includes(page.page_type) ? 0.75 : 0) +
        ({ hot: 0.2, warm: 0.05, cold: -0.2 }[page.storage_tier] ?? 0) +
        ({ fresh: 0.4, unknown: 0, stale: -5 }[page.freshness] ?? 0);
      page.retrieval_signals = { semantic: candidate.cosine, planner_intent: plan.intent };
      if (matchesFilters(store, page, filters, project)) {
        pages.push(page);
        seen.add(page.slug);
      }
    }

    if (ranking) {
      // An alias can be present only in applicability, outside the FTS text.
      // Rehydrate just the matching roots and recheck the ordinary filters.
      if (mode !== "exact") for (const page of store.pageRecordsBySlugs(ranking.seeds.filter(slug => !seen.has(slug))).values()) {
        if (!matchesFilters(store, page, filters, project) || (!includeEphemeral && !retentionVisible(page.retention, page.retention_until, store.asOf))) continue;
        pages.push(page);
        seen.add(page.slug);
      }
      store.applyCorrections(pages);
      ranking.optionalRelations(pages);
      for (const page of pages) ranking.apply(page);
    }
    if (plan.graph_depth > 0 && store.config.retrieval?.hybrid_graph !== false && pages.length > 0) {
      let frontier = new Map([...pages].sort((left, right) => right.score - left.score).slice(0, 5).map((page) => [page.slug, page.score]));
      const graphScores = new Map<string, { score: number; seed: string; depth: number }>();
      for (let depth = 1; depth <= plan.graph_depth && frontier.size > 0; depth += 1) {
        const placeholders = [...frontier].map(() => "?").join(",");
        const edgeRows = database
          .prepare(
            `SELECT e.from_slug,e.to_slug,e.kind FROM edges e
             JOIN pages p ON p.slug=CASE WHEN e.from_slug IN (${placeholders}) THEN e.to_slug ELSE e.from_slug END
             WHERE (e.from_slug IN (${placeholders}) OR e.to_slug IN (${placeholders})) AND ${filter.sql}
             LIMIT 2000`,
          )
          .all(...frontier.keys(), ...frontier.keys(), ...frontier.keys(), ...filter.values) as Row[];
        const next = new Map<string, number>();
        for (const edge of edgeRows) {
          const from = text(edge.from_slug);
          const to = text(edge.to_slug);
          const seed = frontier.has(from) ? from : frontier.has(to) ? to : null;
          const candidate = seed === from ? to : from;
          if (!seed || seen.has(candidate)) continue;
          const score = (frontier.get(seed) ?? 0) * (depth === 1 ? 0.28 : 0.16);
          if (score > (graphScores.get(candidate)?.score ?? 0)) graphScores.set(candidate, { score, seed, depth });
          if (score > (next.get(candidate) ?? 0)) next.set(candidate, score);
        }
        frontier = next;
      }
      const selectedGraph = [...graphScores].sort((a, b) => b[1].score - a[1].score).slice(0, rankingLimit * 3);
      const graphPages = store.pageRecordsBySlugs(selectedGraph.map(([slug]) => slug));
      for (const [slug, signal] of selectedGraph) {
        const page = graphPages.get(slug);
        if (!page) continue;
        page.score = signal.score + ({ fresh: 0.4, unknown: 0, stale: -5 }[page.freshness] ?? 0);
        page.retrieval_signals = { graph: signal.score, related_to: signal.seed, graph_depth: signal.depth };
        ranking?.apply(page);
        if (matchesFilters(store, page, filters, project)) {
          pages.push(page);
          seen.add(slug);
        }
      }
    }

    if (includeSources) {
      // An uncorrelated IN set is evaluated once. The former per-source EXISTS
      // repeatedly normalized every page and exhausted V8 handles on real corpora.
      const scopedIds = Object.keys(filters).length ? (database.prepare(
        filteredEvidenceSql(database, filter.sql, store.getState("current_generation"))).all(...filter.values) as Row[]).map(row => text(row.id)) : null;
      const sourceFilter = scopedIds ? "AND s.id IN (SELECT value FROM json_each(?))" : "";
      const sourceValues = scopedIds ? [JSON.stringify(scopedIds)] : [];
      const candidates = new Map<string, Row & { anchor_hits: number; page_support: number; title_match: number }>();
      const collect = (match: string, count: number, anchor: boolean): void => {
        if (scopedIds?.length === 0) return;
        const rows = database.prepare(`SELECT s.id,s.title,bm25(sources_fts,0.0,4.0,1.0,0.5) rank
          FROM sources_fts JOIN sources s ON s.id=sources_fts.source_id
          WHERE sources_fts MATCH ? ${sourceFilter} ORDER BY rank LIMIT ?`).all(match, ...sourceValues, count) as Row[];
        for (const row of rows) {
          const id = text(row.id), current = candidates.get(id);
          candidates.set(id, { ...row, anchor_hits: (current?.anchor_hits ?? 0) + Number(anchor),
            page_support: current?.page_support ?? 0, title_match: current?.title_match ?? 0 });
        }
      };
      collect(ftsQuery(query, plan.lexical_terms), Math.min(120, Math.max(30, limit * 4)), false);
      const identifiers = queryIdentifiers(query);
      for (const identifier of identifiers) {
        const match = `"${identifier.replaceAll('"', '""')}"`;
        const count = Number((database.prepare("SELECT COUNT(*) n FROM sources_fts WHERE sources_fts MATCH ?").get(match) as Row).n);
        // Product names and common protocol words are not rare API anchors.
        if (count <= 20) collect(match, Math.max(6, limit), true);
      }
      const eligible = scopedIds ? new Set(scopedIds) : undefined;
      const addMetadata = (id: string, support: number, titleMatch = false): void => {
        if (eligible && !eligible.has(id)) return;
        const current = candidates.get(id);
        const row = current ?? database.prepare("SELECT id,title FROM sources WHERE id=?").get(id) as Row | undefined;
        if (!row) return;
        candidates.set(id, { ...row, rank: row.rank ?? 0, anchor_hits: current?.anchor_hits ?? 0,
          page_support: Math.max(current?.page_support ?? 0, support), title_match: Number(Boolean(titleMatch || current?.title_match)) });
      };
      // Page citations are trusted leads to original evidence, including short
      // canonical operation records that broad FTS terms can otherwise bury.
      [...pages].sort((a, b) => b.score - a.score).slice(0, 3).forEach((page, index) =>
        page.sources.slice(0, 24).forEach(ref => addMetadata(text(ref.source_id), 1 / (index + 1))));
      const { named, unique } = namedSources(database, query, eligible);
      for (const id of named) addMetadata(id, 0, true);
      if (unique) {
        const citations = titleCitations(database, store.getState("current_generation"), unique, filter);
        const missing = [...citations.keys()].filter(slug => !seen.has(slug));
        for (const page of store.pageRecordsBySlugs(missing).values()) {
          if (!includeEphemeral && !retentionVisible(page.retention, page.retention_until, store.asOf)) continue;
          ranking?.apply(page);
          if (matchesFilters(store, page, filters, project)) pages.push(page);
        }
        for (const page of pages) {
          const role = citations.get(page.slug);
          if (role) {
            page.retrieval_signals.source_title = role;
            priority.set(page.slug, 2);
          }
        }
      }
      const metadataScore = (row: Row & { anchor_hits: number; page_support: number; title_match: number }): number =>
        row.title_match * 100 + row.anchor_hits * 20 + row.page_support * 12 + boundedBm25(Number(row.rank)) * 1.5 + overlap(text(row.title)) * 5;
      const byTitle = (a: unknown, b: unknown) => Number(b === unique) - Number(a === unique);
      const ranked = [...candidates.values()].map(row => ({ row, score: metadataScore(row) })).sort((a, b) =>
        byTitle(a.row.id, b.row.id) || b.score - a.score || text(a.row.id).localeCompare(text(b.row.id)),
      );
      const sourceRows = ranked.slice(0, Math.min(60, Math.max(10, limit * 2)));
      for (const { row } of sourceRows) {
        // Read one body at a time; do not materialize 120 potentially huge texts.
        const source = database.prepare("SELECT * FROM sources WHERE id=?").get(text(row.id)) as Row | undefined;
        if (!source) continue;
        const extracted = text(source.extracted_text);
        const excerpts = sourcePassages(text(row.id), extracted, query, tokens);
        const score =
          boundedBm25(Number(row.rank ?? 0)) * 1.5 +
          row.title_match * 100 + row.anchor_hits * 20 + row.page_support * 12 +
          overlap(excerpts.map(item => item.text).join("\n")) * 8 +
          overlap(text(row.title)) * 5;
        sources.push({
          kind: "source",
          source_id: text(row.id),
          title: text(row.title),
          original_uri: text(source.original_uri),
          stored_path: text(source.stored_path),
          media_type: text(source.media_type),
          snippet: excerpts[0]?.text ?? "",
          excerpts,
          score,
        });
      }
      sources.sort((a, b) =>
        byTitle(a.source_id, b.source_id) || b.score - a.score || a.source_id.localeCompare(b.source_id),
      );
      sources.splice(limit);
      const observations = store.sourceObservations(sources.map(source => source.source_id));
      const origins = store.sourceOrigins(sources.map(source => source.source_id));
      for (const source of sources) {
        const values = observations.get(source.source_id) ?? [];
        source.observations = [...values.filter(item => filters.version && versionMatches(normalize(text(item.branch)),normalize(filters.version))),
          ...values.slice(-8)].filter((item, index, all) => all.findIndex(value => value.id === item.id) === index).slice(0, 16)
          .map(({ branch, base_commit, repo_dirty, git_blob_oid, observed_at }) => ({ branch, base_commit, repo_dirty, git_blob_oid, observed_at }));
        source.origins = (origins.get(source.source_id) ?? []).slice(-8).map(({ original_uri, source_version, observed_at }) => ({ original_uri, source_version, observed_at }));
      }
    }
  } finally {
    store.release(database);
  }

  // Finding a named page is independent of finding a document with the
  // same name. Ambiguous hits remain cautions, never verified instructions.
  store.applyCorrections(pages);
  const name = normalize(literal);
  let titles = 0;
  let reference: string | undefined;
  if (name) for (const page of pages) {
    const title = normalize(wholeTitle(page.title)) === name;
    if (!title && !page.aliases.some(alias => normalize(wholeTitle(alias)) === name)) continue;
    page.retrieval_signals.name_match = title ? "title" : "alias";
    if (title) titles++;
    const review = page.review?.kind;
    if (!["verified", "provisional", "disputed"].includes(page.status) ||
        page.freshness === "stale" || page.freshness_requires_review ||
        (review && !["ambiguous", "other_scope", "conflict"].includes(review))) continue;
    // A disputed title can be inspected alongside the answer. An explicit
    // scope needs a positive match even when conflict masks other_scope.
    const caution = page.status !== "verified" || review === "other_scope" || review === "conflict";
    const requireSubject = caution && Boolean(options.explicitSubject || filters.project);
    if (!(ranking?.permitsNameMatch(page, requireSubject) ?? !requireSubject)) continue;
    if (!caution) priority.set(page.slug, title ? 4 : 3);
    else if (title) reference = page.slug;
  }
  pages.sort((left, right) =>
    right.score - left.score ||
    Number(right.status === "verified") - Number(left.status === "verified") ||
    right.confidence - left.confidence,
  );
  const { embed } = createEmbedder(store);
  const queryVector = embed(plan.semantic_query);
  const vectors = new Map<string, Float32Array>(), scores = new Map<string, number>();
  for (const page of pages) {
    const vector = embed(`${page.title}\n${page.summary}\n${page.body.slice(0, 12_000)}`);
    vectors.set(page.slug, vector);
    // Give usable evidence a small edge over near ties after corrections.
    // A stronger match or an explicit name can still surface a warning.
    scores.set(page.slug, page.score + cosine(queryVector, vector) * 2 + Number(verifiedForUse(page)));
  }
  // A title can itself contain another subject's alias. Keep a unique
  // reference reachable after the leading answer, with its review intact.
  const selectedPages = mmrSelect(pages, vectors, scores, limit, plan.diversity, 4, priority, titles === 1 ? reference : undefined);
  const compare = mode === "related" || mode === "global" ||
    /关系|关联|共同|共性|反例|冲突|对比|异同|排查顺序|综合|\b(compare|related|contrast|conflict|cases|relationship|counterexample|common pattern)\b/i.test(query);
  const comparison = compare && selectedPages.length ? compareEvidence(store.connect(), selectedPages) : undefined;
  const durationMs = performance.now() - started;
  return {
    query,
    pages: selectedPages,
    ...(comparison ? { comparison } : {}),
    sources,
    duration_ms: Number(durationMs.toFixed(3)),
    current_generation: store.getState("current_generation"),
    trace_id: null,
    mode,
    filters,
    query_plan: plan,
  };
}

export interface SearchDelivery { pages: string[]; sources: string[]; references: string[] }
export function formatContext(
  result: SearchResult, maxChars = 30_000, summariesOnly = false, delivery?: SearchDelivery,
  scope: "generation" | "selection" = "generation",
): string {
  if (!Number.isFinite(maxChars) || maxChars < 0) throw new Error("max-chars must be a non-negative finite number");
  const budget = Math.trunc(maxChars);
  if (result.project_choices) {
    const message = "项目名称不唯一，请用完整项目标识重新搜索。";
    const choices = result.project_choices.join("\n");
    return (message.length + choices.length + 1 <= budget ? message + "\n" + choices :
      message + "候选标识见 JSON 的 project_choices 字段。").slice(0, budget);
  }
  const comparison = result.comparison;
  const overview = comparison && [
    "Compared visible records only. Copies do not add support. Links and repetition do not prove cause.",
    ...comparison.observations.map(o => o.state + " · " + o.text + " (" + o.validity_scope + ") " +
      o.cases.map(c => c.slug + " → " + c.source_id + " " + c.locator).join(", ")),
    ...comparison.relations.map(r => r.from + " " + r.kind + " " + r.to),
    ...(comparison.check_first.length ? ["Check first: " + comparison.check_first.join(", ")] : []),
    ...(!comparison.observations.length ? ["No exact claim supported by the available original passages."] : []),
  ].join("\n");
  const showComparison = comparison && overview && overview.length <= budget / 4;
  if (showComparison) {
    for (const observation of comparison.observations) for (const item of observation.cases) delivery?.pages.push(item.slug);
    for (const relation of comparison.relations) delivery?.references.push(relation.from, relation.to);
  }
  // Compilation already supplies the original query text in the evidence.
  // Bind even reference-only pages without spending the budget on a second
  // copy of that text or invalidating work on an unrelated publication.
  const origin = scope === "selection"
    ? ["Selection: " + sha256(stableJson(result.pages.map(p =>
        [p.slug, p.content_hash, p.freshness, p.freshness_requires_review, p.storage_tier, p.review])))]
    : [`Query: ${result.query}`, `Generation: ${result.current_generation ?? "none"}`, `Trace: ${result.trace_id ?? "not-recorded"}`];
  const header = ["# Business Wiki retrieval", ...origin,
    `Mode: ${result.mode}`, `Filters: ${JSON.stringify(result.filters)}`,
    `Ranked selection: ${result.pages.length} page(s); not an exhaustive search of the corpus.`,
    "Reference-only pages need context page <slug>; source excerpts need context source <source-id>.",
    ...(showComparison ? [overview] : [])].join("\n");
  const sourceEntries = result.sources.map(source => ({
    kind: "sources" as const, id: source.source_id,
    reference: `- [reference only] context source ${source.source_id}`,
    block: [`## Original source evidence: ${source.title} (\`${source.source_id}\`)`, `Origin: ${source.original_uri}`,
      ...(source.observations?.length ? [`Repository observations: ${JSON.stringify(source.observations)}`] : []),
      ...(source.origins?.some(item => item.source_version) ? [`Source revisions: ${JSON.stringify(source.origins)}`] : []),
      "Cite only contiguous original text below, preserving whitespace. Compiled-page prose is not an original quotation.",
      "Prefer verifying its passage_id (or exact offsets and fingerprint) to materialize the original quote instead of retyping it. Review its meaning and scope separately.",
      ...(source.excerpts?.length ? source.excerpts.map(item =>
        `Passage ${item.id} | chars:${item.offset}-${item.end_offset}/${item.total_chars} | fingerprint:${item.content_fingerprint}\n${item.text}`) : [source.snippet]),
      "A passage is not the whole source. Before declaring information absent, inspect remaining source windows or refine the query."].join("\n"),
  }));
  const pageEntries = [
    ...result.pages.map(page => ({
      kind: "pages" as const, id: page.slug,
      reference: `- [reference only] context page ${page.slug}`,
      block: [`## ${page.title} (\`${page.slug}\`)`,
        `Memory scope: ${page.memory_scope} | Retention: ${page.retention}`,
        `Status: ${page.status} | Confidence: ${page.confidence} | Freshness: ${page.freshness_requires_review ? "code review pending" : page.freshness} | Storage: ${page.storage_tier}`,
        `Validity: ${page.validity_scope}`,
        ...(page.review ? [`Review before use: ${JSON.stringify(page.review)}`] : []),
        ...(page.applicability ? [`Applicability: ${JSON.stringify(page.applicability)}`] : []),
        page.summary, ...(summariesOnly ? [] : [page.body]), "Sources:",
        page.sources.map(source => `- ${text(source.source_id)}: ${text(source.locator)}`).join("\n") || "- none",
      ].join("\n"),
    })),
  ];
  // Original evidence must reach the caller even when compiled pages are long.
  const entries = [...sourceEntries.slice(0, 2), ...pageEntries, ...sourceEntries.slice(2)];
  const blocks: string[] = [];
  let full = 0;
  let refs = 0;
  let cursor = 0;
  const footer = (end: number, count: number, references: number): string =>
    `Selection delivery: ${count}/${entries.length} ${summariesOnly ? "summaries/excerpts" : "pages/excerpts"}; ${references} reference-only; ${entries.length - end} not shown. Use search --json for the selected IDs; this selection cannot prove absence of other knowledge.`;
  for (; cursor < entries.length; cursor += 1) {
    const entry = entries[cursor]!;
    const fits = (block: string, count: number, references: number): boolean =>
      [header, ...blocks, block, footer(cursor + 1, count, references)].join("\n\n").length <= budget;
    if (fits(entry.block, full + 1, refs)) { blocks.push(entry.block); delivery?.[entry.kind].push(entry.id); full += 1; }
    else if (fits(entry.reference, full, refs + 1)) { blocks.push(entry.reference); delivery?.references.push(entry.id); refs += 1; }
    else break;
  }
  const rendered = [header, ...blocks, footer(cursor, full, refs)].join("\n\n");
  if (rendered.length <= budget) return rendered;
  const fallback = "Supplementary search omitted by budget. Use search --json for selected IDs; no page content was delivered.\n";
  return fallback.length <= budget ? fallback : "";
}
