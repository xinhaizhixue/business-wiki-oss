import type { WikiPage } from "./contracts.js";
import { pageHash } from "./publisher.js";
import type { Store } from "./store.js";
import { redactText, stableJson } from "./util.js";
import { validateProposal } from "./validation.js";

type Revision =
  | { state: "none" | "unavailable" }
  | { state: "available"; generation: string; hash: string; at: string; changedAt: string; legacy: boolean };

/** Follow publication parents, never an unrelated branch, timestamp or client-selected version.
 * Only indexed metadata is needed until the reader explicitly opens a comparison.
 * Call within the page's readSnapshot. */
function priorEdition(store: Store, page: WikiPage): Revision {
  if (page.retention !== "durable" || !page.content_hash) return { state: "none" };
  const db = store.connect();
  try {
    const mapped = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='generation_page_map'").get();
    const generation = db.prepare("SELECT parent_id,status,published_at FROM generations WHERE id=?");
    const mapping = mapped && db.prepare("SELECT content_hash FROM generation_page_map WHERE generation_id=? AND slug=?");
    const legacy = db.prepare("SELECT content_hash FROM page_versions WHERE generation_id=? AND slug=?");
    let cursor = store.getState("current_generation");
    let changedAt = "";
    const seen = new Set<string>();
    while (cursor) {
      if (seen.has(cursor)) return { state: "unavailable" };
      seen.add(cursor);
      const row = generation.get(cursor);
      if (!row || row.status !== "published" || typeof row.published_at !== "string") return { state: "unavailable" };
      const at = row.published_at;
      const entry = mapping?.get(cursor, page.slug);
      const hash = (entry ?? legacy.get(cursor, page.slug))?.content_hash;
      if (!hash) return { state: changedAt ? "none" : "unavailable" };
      if (hash !== page.content_hash) {
        if (!changedAt || typeof hash !== "string") return { state: "unavailable" };
        return { state: "available", generation: cursor, hash, at, changedAt, legacy: !entry };
      }
      changedAt = at;
      cursor = row.parent_id ? String(row.parent_id) : null;
    }
    return { state: "none" };
  } finally {
    store.release(db);
  }
}

export function revisionHint(store: Store, page: WikiPage) {
  try {
    return priorEdition(store, page).state;
  } catch {
    return "unavailable";
  } // Older or damaged history must not hide live content.
}

function difference(before: WikiPage, after: WikiPage, at: string) {
  const claims = new Set(after.claims.map(stableJson));
  const references = new Set(after.sources.map(stableJson));
  return {
    at,
    title: before.title,
    status: before.status,
    validity_scope: before.validity_scope,
    applicability: before.applicability ?? null,
    claims: before.claims.filter((claim) => !claims.has(stableJson(claim))),
    sources: before.sources.filter((ref) => !references.has(stableJson(ref))),
  };
}

function sourceLabels(store: Store, page: WikiPage) {
  const db = store.connect();
  try {
    const ids = JSON.stringify([...new Set(page.sources.map((ref) => ref.source_id))]);
    const rows = db
      .prepare(
        `SELECT id,title FROM sources WHERE id IN (SELECT value FROM json_each(?))
      UNION ALL SELECT id,event_type AS title FROM events WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(ids, ids);
    return rows.map((row) => ({ id: String(row.id), title: redactText(String(row.title)) }));
  } finally {
    store.release(db);
  }
}

/** Local UI only. No model invocation, writes, restoration or old body in the response. */
export function comparePage(store: Store, slug: string, expected: string) {
  return store.readSnapshot((view) => {
    if (!expected || view.getState("current_generation") !== expected)
      throw new Error("资料已经更新，请从新版重新查询。");
    const current = view.wikiPage(slug);
    if (!current) throw new Error("当前知识页不可用，请重新查询。");
    const unavailable = { state: "unavailable" as const, generation: expected };
    try {
      const previous = priorEdition(view, current);
      if (previous.state !== "available") return { state: previous.state, generation: expected };
      const db = view.connect();
      let raw;
      try {
        raw = previous.legacy
          ? db
              .prepare("SELECT page_json FROM page_versions WHERE slug=? AND generation_id=? AND content_hash=?")
              .get(slug, previous.generation, previous.hash)
          : db.prepare("SELECT page_json FROM page_objects WHERE slug=? AND content_hash=?").get(slug, previous.hash);
      } finally {
        view.release(db);
      }
      if (typeof raw?.page_json !== "string") return unavailable;
      const prior = JSON.parse(raw.page_json) as WikiPage;
      if (
        prior.slug !== current.slug ||
        prior.retention !== "durable" ||
        prior.memory_scope !== current.memory_scope ||
        prior.content_hash !== previous.hash ||
        pageHash(prior) !== previous.hash ||
        pageHash(current) !== current.content_hash
      )
        return unavailable;
      // Recheck schema, secrets, current evidence and observations. A historical read
      // cannot be required to contain facts first verified after that edition.
      const { created_at, updated_at, content_hash, ...candidate } = prior;
      validateProposal(
        view.config,
        view,
        {
          decision: "publish",
          risk: "low",
          reason: "Read a retained edition",
          pages: [candidate],
          issues: [],
        },
        { preserveVerified: false },
      );
      return {
        state: "available" as const,
        generation: expected,
        labels: sourceLabels(view, prior),
        previous: difference(prior, current, previous.at),
        current: difference(current, prior, previous.changedAt),
        scope_changed:
          current.validity_scope !== prior.validity_scope ||
          stableJson(current.applicability ?? null) !== stableJson(prior.applicability ?? null),
        body_changed: prior.body !== current.body || prior.summary !== current.summary,
      };
    } catch {
      return unavailable;
    }
  });
}
