import type { Store } from "./store.js";
import { stableJson, utcNow } from "./util.js";

export type Lane = "semantic" | "deep" | "applicability";
export interface Progress<T = Record<string, unknown>> {
  slug: string;
  pageHash: string;
  reason: string;
  firstAt: string;
  updatedAt: string;
  retryAt: string | null;
  attempts: number;
  waitingForEvidence?: boolean;
  priorityReview?: boolean;
  unseenSegments?: boolean;
  checkOtherCitations?: boolean;
  data: T;
}

export function firstIsolation(row: Pick<Progress, "reason" | "attempts">): boolean {
  return row.reason === "isolated-single-page" && row.attempts === 1;
}

export function readyForReview(row: Pick<Progress, "retryAt" | "waitingForEvidence">, now: number): boolean {
  return !row.waitingForEvidence && (!row.retryAt || Date.parse(row.retryAt) <= now);
}

/** Compact metadata for scheduling. Only the selected page needs its receipt bodies. */
export function backlog(store: Store, kind: Lane): Map<string, Omit<Progress, "data">> {
  const db = store.connect();
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='maintenance_progress'").get()) return new Map();
    // Do not spend periodic model calls on a completed but inconclusive
    // review. Resume on a changed page or an updated record it actually cites.
    // A changed citation also wakes an isolated conflict or concern early.
    // A repeated segment objection can wait for evidence only after the
    // reviewer has seen it again. Other disputes keep their timed retry.
    const indexed = db.prepare("SELECT 1 FROM state WHERE key='page_evidence.generation' AND value=(SELECT value FROM state WHERE key='current_generation')").get();
    const waiting = indexed ? new Map(db.prepare(`
      SELECT m.slug, NOT EXISTS(SELECT 1 FROM page_evidence e WHERE e.slug=m.slug AND (
          EXISTS(SELECT 1 FROM sources s WHERE s.id=e.source_id AND s.processed_at>m.updated_at)
          OR EXISTS(SELECT 1 FROM source_origins o WHERE o.source_id=e.source_id AND o.observed_at>m.updated_at)
          OR EXISTS(SELECT 1 FROM source_observations o WHERE o.source_id=e.source_id AND o.observed_at>m.updated_at)
          OR EXISTS(SELECT 1 FROM plaintext_authorizations a WHERE a.source_id=e.source_id AND a.authorized_at>m.updated_at)
        )) wait_for_change
      FROM maintenance_progress m JOIN pages p ON p.slug=m.slug AND p.content_hash=m.page_hash
      WHERE m.kind=? AND (m.reason IN ('needs-evidence','review-concern','missing-cited-evidence') OR
        (m.kind='applicability' AND m.reason IN ('conflict','review-not-accepted'))) AND m.retry_at IS NOT NULL
        AND (unixepoch(m.retry_at)-unixepoch(m.updated_at))>=21600
        AND EXISTS(SELECT 1 FROM page_evidence e WHERE e.slug=m.slug)
        AND (m.reason!='missing-cited-evidence' OR NOT EXISTS(
          SELECT 1 FROM page_evidence e WHERE e.slug=m.slug
            AND NOT EXISTS(SELECT 1 FROM sources s WHERE s.id=e.source_id)
            AND NOT EXISTS(SELECT 1 FROM events v WHERE v.id=e.source_id)))`)
      .all(kind).map(row => [String(row.slug), Boolean(row.wait_for_change)])) : new Map<string, boolean>();
    // Older plans separated sources for a claim or showed the final
    // reviewer only excerpts. Share one opportunity per lane per hour.
    // The planner must prove it can supply additional material before a call.
    const now = Date.now();
    const last = waiting.size && Number(store.getState("maintenance.citations." + kind));
    const revisit = waiting.size && now - last >= 3_600_000 ? db.prepare(`
      SELECT m.slug FROM maintenance_progress m JOIN pages p ON p.slug=m.slug AND p.content_hash=m.page_hash
      WHERE m.kind=? AND m.reason='needs-evidence' AND m.retry_at<=? AND json_valid(m.progress_json)
        AND ((json_extract(m.progress_json,'$.checkedCitations') IS NULL
          AND json_array_length(m.progress_json,'$.passed')>0
          AND json_array_length(m.progress_json,'$.held')=1
          AND json_array_length(m.progress_json,'$.passed')+2=json_extract(m.progress_json,'$.total')
          AND EXISTS(SELECT 1 FROM claims c WHERE c.page_slug=m.slug AND c.superseded_at IS NULL
            AND json_valid(c.evidence_json) AND json_array_length(c.evidence_json)>1))
        OR (json_extract(m.progress_json,'$.checkedFullContext') IS NULL
          AND (m.kind!='applicability' OR (json_type(m.progress_json,'$.candidate')='object'
            AND json_extract(m.progress_json,'$.candidateKey') GLOB 'scope-v2:*'))
          AND ((json_array_length(m.progress_json,'$.passed')=0 AND json_array_length(m.progress_json,'$.held')>1
            AND json_array_length(m.progress_json,'$.held')+1=json_extract(m.progress_json,'$.total')
            AND EXISTS(SELECT 1 FROM page_evidence e WHERE e.slug=m.slug AND e.source_id GLOB 'evt-*' LIMIT 1 OFFSET 1))
          OR (json_extract(m.progress_json,'$.segment') GLOB 'F[0-9]*'
            AND json_array_length(m.progress_json,'$.passed')>0
            AND json_array_length(m.progress_json,'$.held')=0
            AND json_array_length(m.progress_json,'$.passed')+1=json_extract(m.progress_json,'$.total')))))
      ORDER BY m.updated_at,m.slug LIMIT 1`).get(kind, new Date(now).toISOString())?.slug : undefined;
    const rows = db
      .prepare(
        `SELECT m.slug,m.page_hash,m.reason,m.first_at,m.updated_at,m.attempts,
          CASE WHEN p.content_hash=m.page_hash THEN m.retry_at END retry_at,
          CASE WHEN m.reason='review-concern' AND json_valid(m.progress_json)
            THEN json_extract(m.progress_json,'$.confirmedConcern') END confirmed_concern,
          CASE WHEN m.reason IN ('invalid-audit-output','in-progress','run-budget','review-unavailable')
            AND json_valid(m.progress_json) THEN
            (m.reason='invalid-audit-output' AND (json_type(m.progress_json,'$.segment')='text'
              OR json_extract(m.progress_json,'$.summaryFailures')>0))
            OR (json_array_length(m.progress_json,'$.passed')>0 AND
              json_array_length(m.progress_json,'$.passed')+1=json_extract(m.progress_json,'$.total')
              AND coalesce(json_array_length(m.progress_json,'$.held'),0)=0)
          END priority_review,
          CASE WHEN m.kind!='applicability' AND m.reason='needs-evidence' AND m.retry_at IS NULL
            AND p.content_hash=m.page_hash AND json_valid(m.progress_json) THEN
              json_array_length(m.progress_json,'$.held')>0 AND
              json_array_length(m.progress_json,'$.held')+json_array_length(m.progress_json,'$.passed')+1
                < json_extract(m.progress_json,'$.total')
          END unseen_segments
         FROM maintenance_progress m LEFT JOIN pages p ON p.slug=m.slug
         WHERE m.kind=? ORDER BY m.updated_at,m.first_at,m.slug`,
      )
      .all(kind);
    return new Map(
      rows.map((r) => [
        String(r.slug),
        {
          slug: String(r.slug),
          pageHash: String(r.page_hash),
          firstAt: String(r.first_at),
          updatedAt: String(r.updated_at),
          retryAt: r.retry_at && waiting.get(String(r.slug)) !== false ? String(r.retry_at) : null,
          ...((r.reason === "needs-evidence" || r.reason === "missing-cited-evidence" || r.confirmed_concern === 1) && waiting.get(String(r.slug))
            ? r.slug === revisit ? { checkOtherCitations: true } : { waitingForEvidence: true } : {}),
          ...(r.priority_review === 1 ? { priorityReview: true } : {}),
          ...(r.unseen_segments === 1 ? { unseenSegments: true } : {}),
          attempts: Number(r.attempts),
          reason: String(r.reason),
        },
      ]),
    );
  } finally {
    store.release(db);
  }
}

export function progressData(store: Store, kind: Lane, slug: string): unknown {
  const db = store.connect();
  try {
    const row = db.prepare("SELECT progress_json FROM maintenance_progress WHERE kind=? AND slug=?").get(kind, slug);
    if (!row) return null;
    try {
      return JSON.parse(String(row.progress_json));
    } catch {
      return null;
    }
  } finally {
    store.release(db);
  }
}

export function deferPage(
  store: Store,
  kind: Lane,
  page: { slug: string; content_hash?: string },
  reason: string,
  data: unknown = {},
  retryAfterSeconds = 0,
  failed = false,
): void {
  const db = store.connect();
  try {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO maintenance_progress(kind,slug,page_hash,reason,first_at,updated_at,retry_at,attempts,progress_json) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(kind,slug) DO UPDATE SET page_hash=excluded.page_hash,reason=excluded.reason,
      updated_at=excluded.updated_at,retry_at=excluded.retry_at,
      attempts=CASE WHEN page_hash=excluded.page_hash THEN attempts+excluded.attempts ELSE excluded.attempts END,
      progress_json=excluded.progress_json`,
    ).run(
      kind,
      page.slug,
      page.content_hash ?? "",
      reason,
      now,
      now,
      retryAfterSeconds > 0 ? new Date(Date.parse(now) + retryAfterSeconds * 1000).toISOString() : null,
      Number(failed),
      stableJson(data),
    );
  } finally {
    store.release(db);
  }
}

export function resolvePage(store: Store, kind: Lane, slug: string): void {
  const db = store.connect();
  try {
    db.prepare("DELETE FROM maintenance_progress WHERE kind=? AND slug=?").run(kind, slug);
  } finally {
    store.release(db);
  }
}

export function progressSummary(store: Store, kind: Lane): Record<string, unknown> {
  const queue = [...backlog(store, kind).values()];
  const now = Date.now();
  const ready = queue.filter(item => readyForReview(item, now)).length;
  const waiting = queue.filter(item => item.waitingForEvidence).length;
  const reasons = new Map<string, number>();
  for (const value of queue) reasons.set(value.reason, (reasons.get(value.reason) ?? 0) + 1);
  const oldest = queue.reduce<string | null>((at, row) => (!at || row.firstAt < at ? row.firstAt : at), null);
  const preview = queue.slice(0, 12);
  // Keep the first isolated failure visible even in a large backlog.
  const isolated = kind !== "applicability" && queue.find(firstIsolation);
  if (isolated && !preview.includes(isolated)) preview[preview.length - 1] = isolated;
  const db = store.connect();
  try {
    const days = db.prepare("SELECT 1 FROM sqlite_master WHERE name='maintenance_daily'").get()
      ? db
          .prepare(
            "SELECT day,first_pending,last_pending,added,completed,failed FROM maintenance_daily WHERE kind=? ORDER BY day DESC LIMIT 8",
          )
          .all(kind)
      : [];
    return {
      pending: queue.length,
      oldest_at: oldest,
      ready,
      cooling: queue.length - ready - waiting,
      waiting_for_evidence: waiting,
      oldest_wait_seconds: oldest ? Math.max(0, Math.floor((Date.now() - Date.parse(oldest)) / 1000)) : null,
      reasons: Object.fromEntries(reasons),
      next: preview.map(({ slug, reason, firstAt, retryAt, attempts, pageHash, waitingForEvidence, checkOtherCitations }) => {
        const data = progressData(store, kind, slug) as Record<string, unknown> | null;
        return {
          slug,
          reason,
          first_at: firstAt,
          retry_at: waitingForEvidence ? null : retryAt,
          resume_on: waitingForEvidence ? "evidence-change" : checkOtherCitations ? "additional-citations" : retryAt ? "retry-time" : "next-turn",
          attempts,
          page_hash: pageHash,
          completed: Array.isArray(data?.passed) ? data.passed.length : null,
          awaiting_evidence: Array.isArray(data?.held) ? data.held.length : 0,
          total: data?.total ?? null,
          segment: data?.segment ?? null,
          finding: typeof data?.finding === "string" ? data.finding : null,
        };
      }),
      days,
    };
  } finally {
    store.release(db);
  }
}

/** Daily observed changes. Count an item added then completed between samples
 * explicitly. Never present this as a history for days with no observations. */
export function recordDaily(
  store: Store,
  kind: Lane,
  before: number,
  after: number,
  completed: number,
  failed: number,
): void {
  const db = store.connect();
  try {
    const last = db
      .prepare("SELECT last_pending FROM maintenance_daily WHERE kind=? ORDER BY day DESC LIMIT 1")
      .get(kind);
    const added = Math.max(0, before - Number(last?.last_pending ?? before)) + Math.max(0, after - before + completed);
    db.prepare(
      `INSERT INTO maintenance_daily(kind,day,first_pending,last_pending,added,completed,failed) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(kind,day) DO UPDATE SET last_pending=excluded.last_pending,added=added+excluded.added,
      completed=completed+excluded.completed,failed=failed+excluded.failed`,
    ).run(kind, utcNow().slice(0, 10), before, after, added, completed, failed);
  } finally {
    store.release(db);
  }
}
