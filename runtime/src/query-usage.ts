import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Store } from "./store.js";

type Row = Record<string, SQLInputValue>;
export function receiptObject(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* Treat missing historic coverage as unknown. */
  }
  return {};
}
function list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Keep legacy combined logs readable without using a contextual reminder as
 * the desired answer of an evaluation query. */
export function directPages(row: Row): string[] {
  const receipt = receiptObject(row.context_json);
  if (receipt.receipt_version === 2 && Array.isArray(receipt.direct_pages)) return list(receipt.direct_pages);
  try {
    return list(JSON.parse(String(row.result_slugs_json ?? "[]")));
  } catch {
    return [];
  }
}

/** Asking the user to select a project is neither a hit nor a failed lookup. */
export function directOutcome(row: Row, trace = receiptObject(row.context_json)): "unknown" | "project_choice" | "miss" | "hit" {
  if (trace.receipt_version === 2 && trace.project_ambiguous === true) return "project_choice";
  if (trace.receipt_version !== 2 && row.mode === "brief" && trace.id) return "unknown";
  return row.no_result ? "miss" : "hit";
}

/** Opening an evidence record is a separate opt-in observation. It cannot
 * create a query, identify a different generation as viewed, or imply success. */
export function recordInteraction(store: Store, queryId: string, kind: string, target: string, origin: "ui" | "ts-cli") {
  if (
    store.readOnly ||
    !["render", "page", "source"].includes(kind) ||
    (kind === "render" ? !!target || origin !== "ui" : !target)
  ) {
    throw new Error("invalid query interaction");
  }
  const db = store.connect();
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT context_json,generation_id,frontend FROM query_log WHERE id=?").get(queryId);
    if (!row || row.frontend !== origin) throw new Error("unknown query receipt for this frontend");
    const trace = receiptObject(row.context_json);
    if (trace.receipt_version !== 2) throw new Error("query has no delivery receipt");
    const generation = String(db.prepare("SELECT value FROM state WHERE key='current_generation'").get()?.value ?? "");
    if (String(row.generation_id) !== generation) throw new Error("资料已经更新，请从新版重新查询。");
    const pages = new Set([...list(trace.shown_pages), ...list(trace.delivered), ...list(trace.reference_only)]);
    if (kind === "page" && !pages.has(target)) throw new Error("page was not delivered for this query");
    if (kind === "source" && ![...list(trace.shown_sources), ...list(trace.visible_evidence)].includes(target))
      throw new Error("source was not delivered for this query");
    const result = db
      .prepare("INSERT OR IGNORE INTO query_interactions(query_id,kind,target,created_at) VALUES(?,?,?,?)")
      .run(queryId, kind, target, new Date().toISOString());
    db.exec("COMMIT");
    return { recorded: Boolean(result.changes) };
  } finally {
    db.close();
  }
}

export function queryUsage(db: DatabaseSync, queries: Row[], since: string, judged: ReadonlySet<string>) {
  const rendered = new Set<string>(),
    opened = new Set<string>(),
    read = new Set<string>();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='query_interactions'").get()) {
    for (const row of db.prepare("SELECT kind,query_id FROM query_interactions WHERE created_at>=?").iterate(since)) {
      (row.kind === "render" ? rendered : row.kind === "source" ? opened : read).add(String(row.query_id));
    }
  }
  const counts = {
    direct_hits: 0,
    direct_misses: 0,
    direct_unknown: 0,
    project_choices: 0,
    context_only: 0,
    shown: 0,
    delivery_known: 0,
    opened_page: 0,
    opened_source: 0,
    unassessed: 0,
  };
  for (const q of queries) {
    const trace = receiptObject(q.context_json),
      id = String(q.id);
    const current = trace.receipt_version === 2;
    const context = list(trace.delivered);
    // Old brief receipts mixed task rules into the direct results. Do not
    // infer a historical hit or miss when the original result is ambiguous.
    const outcome = directOutcome(q, trace);
    if (outcome === "project_choice") counts.project_choices++;
    else if (outcome === "unknown") counts.direct_unknown++;
    else if (outcome === "miss") {
      counts.direct_misses++;
      if (context.length) counts.context_only++;
    } else counts.direct_hits++;
    if (current && (q.frontend === "ui" ? rendered.has(id) : trace.delivery_scope === "output")) {
      counts.delivery_known++;
      if (context.length || list(trace.shown_pages).length || list(trace.shown_sources).length) counts.shown++;
    }
    if (opened.has(id)) counts.opened_source++;
    if (read.has(id)) counts.opened_page++;
    if (!judged.has(id)) counts.unassessed++;
  }
  return counts;
}
