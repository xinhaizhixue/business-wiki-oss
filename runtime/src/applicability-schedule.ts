import { contextMetadata } from "./context-metadata.js";
import { backlog, progressSummary, readyForReview, resolvePage, type Progress } from "./maintenance-progress.js";
import type { Store } from "./store.js";

interface LegacyRow {
  slug: string;
  content_hash: string;
  title: string;
  created_at: string;
  page_type: string;
  status: string;
}
export interface IndexOptions {
  pages?: string[];
  limit?: number;
  preview?: boolean;
  busy?: boolean;
}

// Transient failures have an actual retry deadline. A completed review
// with a substantive objection stays in the ordinary evidence rotation.
function interrupted(rows: Iterable<Omit<Progress, "data">>, now: number) {
  let first: string | undefined;
  let earliest = Infinity;
  for (const row of rows) {
    if (!row.retryAt || !["index-unavailable", "validation-rejected", "review-unavailable", "invalid-audit-output"].includes(row.reason)) continue;
    const due = Date.parse(row.retryAt);
    if (due <= now && due < earliest) {
      earliest = due;
      first = row.slug;
    }
  }
  return first;
}

// A shared rejection needs an individual decision. This short delay is
// also how older checkpoints distinguish it from a single-page finding.
export const groupRetrySeconds = 120;

/** Recover a single page without advancing the ordinary scan. */
export function indexRecovery(store: Store, indexedAt: number, interval: number) {
  const last = Date.parse(store.getState("context-index.last-recovery") ?? "") || 0;
  const now = Date.now();
  if (now - Math.max(indexedAt, last) < 600_000) return;
  const rows = backlog(store, "applicability");
  const failed = interrupted(rows.values(), now);
  // Allow one overdue split per scan interval. The oldest technical
  // failure still has the first opportunity on every recovery turn.
  const slug = failed ?? (now - last >= interval && [...rows.values()].find(row =>
    row.retryAt && ["needs-evidence", "conflict", "review-not-accepted"].includes(row.reason) &&
    // Older writers sampled the clock twice. Classify in whole seconds
    // but always honor the exact stored deadline below.
    Math.floor((Date.parse(row.retryAt) - Date.parse(row.updatedAt)) / 1000) === groupRetrySeconds &&
    now - Date.parse(row.retryAt) >= interval
  )?.slug);
  if (!slug) return;
  const page = store.wikiPage(slug);
  if (page && !contextMetadata(page.applicability) && rows.get(slug)?.pageHash === page.content_hash)
    return { slug, split: !failed };
}

export function contextIndexDemand(store: Store, since?: number) {
  const scores = new Map<string, number>();
  const recent = new Set<string>();
  let requestedAt: string | null = null;
  const db = store.connect();
  try {
    if (
      db
        .prepare("PRAGMA table_info(query_log)")
        .all()
        .some((column) => column.name === "context_json")
    ) {
      const hasOutcomes = db.prepare("SELECT 1 FROM sqlite_master WHERE name='query_outcomes'").get();
      let rank = 0;
      for (const row of db
        .prepare(
          `SELECT q.context_json,q.created_at,
             COALESCE((SELECT rating FROM query_feedback WHERE query_id=q.id AND source!='hook-auto' ORDER BY created_at DESC,rowid DESC LIMIT 1),
               ${hasOutcomes ? "(SELECT status FROM query_outcomes WHERE query_id=q.id)" : "NULL"}) verdict
           FROM query_log q WHERE q.context_json != '{}' ORDER BY q.created_at DESC, q.rowid DESC LIMIT 100`,
        )
        .iterate()) {
        try {
          const trace = JSON.parse(String(row.context_json));
          if (!Array.isArray(trace.legacy_candidates)) continue;
          const urgent = ["incorrect", "outdated", "misled"].includes(String(row.verdict));
          if (urgent && Array.isArray(trace.shown_pages)) for (const slug of new Set(trace.shown_pages)) {
            if (typeof slug === "string") scores.set(slug, (scores.get(slug) ?? 0) + 2000);
          }
          for (const slug of new Set(trace.legacy_candidates)) {
            if (typeof slug !== "string") continue;
            requestedAt ??= String(row.created_at);
            if (since !== undefined && Date.parse(String(row.created_at)) > since) recent.add(slug);
            scores.set(slug, (scores.get(slug) ?? 0) + 200 - rank);
          }
          rank++;
        } catch {
          /* Malformed legacy records do not influence scheduling. */
        }
      }
    }
  } finally {
    store.release(db);
  }
  return { pages: [...scores.keys()], scores, requested_at: requestedAt, recent };
}

// A trace is historical. The page may have been indexed while the search
// was running, or may be waiting for evidence. Neither warrants waking an
// unrelated scan ahead of its configured interval.
export function hasIndexDemand(store: Store, since: number): boolean {
  const { recent } = contextIndexDemand(store, since);
  if (!recent.size) return false;
  const pending = backlog(store, "applicability");
  const now = Date.now();
  for (const slug of recent) {
    const page = store.wikiPage(slug);
    if (!page || contextMetadata(page.applicability)) continue;
    const row = pending.get(slug);
    if (!row || row.pageHash !== page.content_hash || readyForReview(row, now)) return true;
  }
  return false;
}

function catalog(store: Store) {
  const directory = store.contextDirectory();
  if (!directory) {
    const rows = store.contextCatalog();
    return { total: rows.length, linked: new Set(rows.flatMap(page => page.applicability?.requires ?? [])), missing: rows.filter((page) => !contextMetadata(page.applicability)) as LegacyRow[] };
  }
  const db = store.connect();
  try {
    const missing = db
      .prepare(
        "SELECT slug,title,page_type,status,content_hash,created_at FROM pages WHERE slug IN (SELECT value FROM json_each(?)) ORDER BY slug",
      )
      .all(JSON.stringify(directory.legacy.map((item) => item.slug))) as unknown as LegacyRow[];
    return { total: directory.indexed + directory.legacy.length, linked: new Set(directory.links.flatMap(([, to]) => to)), missing };
  } finally {
    store.release(db);
  }
}

export function contextIndexStatus(
  store: Store,
  options: { offset?: number; limit?: number } = {},
): Record<string, unknown> {
  return store.readSnapshot((view) => {
    const { total, missing } = catalog(view);
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 20)));
    const oldest = missing.reduce<string | null>(
      (date, row) => (!date || row.created_at < date ? row.created_at : date),
      null,
    );
    return {
      generation: view.getState("current_generation"),
      offset,
      next_offset: offset + limit < missing.length ? offset + limit : null,
      pages: total,
      indexed: total - missing.length,
      unindexed: missing.length,
      oldest_unindexed_created_at: oldest,
      next_pages: missing.slice(offset, offset + limit).map(({ slug, title }) => ({ slug, title })),
      cursor: view.getState("context-index.cursor"),
      last_run: view.getState("context-index.last-run"),
      next_batch: Number(view.getState("context-index.batch")) || null,
      backlog: progressSummary(view, "applicability"),
    };
  });
}

export function indexSchedule(store: Store, options: IndexOptions) {
  const { missing, linked } = catalog(store);
  const unresolved = backlog(store, "applicability");
  const matched = new Set(missing.map((item) => item.slug));
  if (!options.preview)
    for (const slug of unresolved.keys()) if (!matched.has(slug)) resolvePage(store, "applicability", slug);
  const specific = Boolean(options.pages?.length);
  const maximum = Math.max(1, Math.min(12, Math.floor(options.limit ?? 2) || 1));
  const adaptive = Number(store.getState("context-index.batch")) || maximum;
  const limit = specific
    ? maximum
    : Math.max(1, Math.min(maximum, adaptive, options.busy ? Math.floor(maximum / 2) : maximum));
  const candidates = missing.filter((row) => !specific || options.pages!.includes(row.slug));
  const now = Date.now();
  const ready = candidates.filter((page) => {
    const item = unresolved.get(page.slug);
    return specific || !item || item.pageHash !== page.content_hash || readyForReview(item, now);
  });
  const cursor = specific ? "" : (store.getState("context-index.cursor") ?? "");
  const rotating = [...ready.filter((page) => page.slug > cursor), ...ready.filter((page) => page.slug <= cursor)];
  const turn = store.getState("context-index.priority-turn");
  const slots = !specific && turn !== "background" ? Math.ceil(limit / 2) : 0;
  const demand = slots ? contextIndexDemand(store).scores : new Map<string, number>();
  const score = (row: LegacyRow) =>
    (demand.get(row.slug) ?? 0) + (linked.has(row.slug) ? 100 : 0) +
    (["procedure", "decision", "checklist"].includes(row.page_type) || row.status === "disputed" ? 50 : 0);
  const priority = !slots
    ? []
    : rotating
        .map((row) => ({ row, score: score(row) }))
        .filter((entry) => entry.score)
        .sort((a, b) => b.score - a.score)
        .slice(0, slots)
        .map((entry) => entry.row);
  // A retry has its own ordering. Looking for it at the scan cursor can
  // leave a failed page behind thousands of unseen ones for a full sweep.
  const bySlug = new Map(ready.map(row => [row.slug, row]));
  const dueRows = [...unresolved.values()].filter(item => bySlug.has(item.slug));
  // An hourly citation check can have a much older timestamp than the
  // actual retries. Let it resume, but keep the reserved turn for a retry.
  const oldest = dueRows.find(item => !item.checkOtherCitations)?.slug ?? dueRows[0]?.slug;
  // A resumed draft should not wait for an entire retry rotation between
  // slices. A promotion still owes the next turn to the oldest ready page.
  const continuation = turn === "retry" ? undefined : interrupted(dueRows, now) ??
    dueRows.find(item => item.priorityReview)?.slug ??
    // Attempts are cumulative for the page. A later valid slice can
    // leave unread neighbors even after a previous failure.
    dueRows.find(item => item.reason === "in-progress" || item.reason === "run-budget" || item.unseenSegments ||
      (item.reason === "needs-evidence" && !item.retryAt && !item.attempts))?.slug ??
    dueRows[0]?.slug;
  const due = oldest ? bySlug.get(continuation ?? oldest) : undefined;
  const fresh = specific ? rotating : rotating.filter(row => !unresolved.has(row.slug));
  const requested = priority[0] && demand.has(priority[0].slug);
  const retry = !specific && (turn === "retry" || turn === "continue" || (slots > 0 ? !requested : !fresh.length));
  const urgent = retry && due ? [due] : priority;
  const order = [...urgent, ...fresh.filter((row) => !urgent.includes(row))].slice(0, limit);
  const isolated = order.findIndex((row) => unresolved.has(row.slug));
  const selected = isolated < 0 ? order : order.slice(0, Math.max(1, isolated));
  const finish = (slugs: string[], success: boolean, failed: boolean) => {
    if (specific || options.preview || !slugs.length) return;
    const sequential = fresh.filter((row) => slugs.includes(row.slug) && !urgent.includes(row));
    const position = sequential.at(-1)?.slug ?? (slugs.includes(fresh[0]?.slug ?? "") ? fresh[0]?.slug : undefined);
    if (position) store.setState("context-index.cursor", position);
    // Under sustained demand, allow one continuation before the reserved
    // oldest retry. Each turn survives Worker restarts and previews.
    const resume = !retry && continuation && continuation !== oldest && !slugs.includes(continuation);
    const next = !slots ? "priority" : resume ? "continue" : oldest && !slugs.includes(oldest) ? "retry" : "background";
    store.setState("context-index.priority-turn", next);
    // A single unresolved page says nothing about the size of the next
    // group. Only shrink after a group failure, never for an isolated retry.
    if (failed && slugs.length > 1)
      store.setState("context-index.batch", String(Math.floor(slugs.length / 2)));
    else if (!options.busy && limit < maximum && (limit === 1 || slugs.length > 1) && (success || failed))
      store.setState("context-index.batch", String(limit + 1));
  };
  return { selected, limit, finish, before: missing.length, candidates: candidates.length, unresolved };
}
