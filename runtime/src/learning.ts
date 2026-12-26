import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { EvidenceRecord, SearchResult } from "./contracts.js";
import type { TaskBriefOptions } from "./intelligence.js";
import { pathContains } from "./config.js";
import { originalSupport } from "./claim-support.js";
import { verifiedForUse } from "./page-evidence.js";
import { receiptObject } from "./query-usage.js";
import { queryOptions } from "./query-contract.js";
import { queryIdentifiers } from "./source-passages.js";
import type { Store } from "./store.js";
import { sha256, stableJson } from "./util.js";

const facets = {
  trigger: /触发|何时|什么时候|时机|\b(?:when|trigger\w*)\b/i,
  field: /字段|参数|入参|\b(?:fields?|parameters?|payload)\b/i,
  consumer: /消费|调用方|谁用|\b(?:consum\w*|caller\w*)\b/i,
  prerequisite: /前置|先决|依赖|\b(?:prerequisite\w*|dependencies|requires?)\b/i,
  verification: /验收|验证|复查|\b(?:verification|verify|check)\b/i,
};
const gaps = new Set(["missing_dependency", "inactive_dependency", "known_conflict", "conflicting_successors"]);
const negative = new Set(["misled", "incorrect", "outdated", "unhelpful", "not_helped", "partial"]);
const list = (value: unknown): string[] => Array.isArray(value) ? value.filter(x => typeof x === "string") : [];
function subject(query: string) {
  const stripped = query.normalize("NFKC").replace(/请问|如何|怎么|什么|请帮我|请查|一下|关于|哪里|的|是否|吗|呢|哪些|\b(?:the|is|are|does|what|how|where|can|please|show|me|for|to|of|a|an|in)\b/gi, " ");
  const facts = (Object.keys(facets) as (keyof typeof facets)[]).filter(f => facets[f].test(query));
  const ids = queryIdentifiers(query);
  const terms = facts.reduce((s, f) => s.replace(facets[f], " "), stripped).toLowerCase().match(/[\p{L}\p{N}_.:/-]{2,80}/gu) ?? [];
  const anchors = [...new Set(ids.length ? ids : terms)].sort().slice(0, 6);
  return { anchors, facts };
}

interface Attempt {
  query: string; generation: string; at: string; cwd: string; replay: Record<string, unknown>;
  shown: string[]; reason: string;
}
interface Group extends ReturnType<typeof subject> { id: string; failures: Attempt[]; success?: Attempt }

/** Local demand, bounded by recent usage. Never interpret a raw search, a
 * normal live lookup, pagination, an unrendered tab or silence as a failure. */
export function learningSignals(db: DatabaseSync, since: string) {
  const groups = new Map<string, Group>();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('query_interactions','query_outcomes')").all().length !== 2) return [];
  const rows = db.prepare("SELECT q.*,o.status AS assessment,o.page_slugs_json AS adopted," +
    "(SELECT rating FROM query_feedback WHERE query_id=q.id AND source!='hook-auto' ORDER BY created_at DESC,rowid DESC LIMIT 1) rating," +
    "EXISTS(SELECT 1 FROM query_feedback WHERE query_id=q.id AND source='hook-auto') corrected " +
    "FROM query_log q LEFT JOIN query_outcomes o ON o.query_id=q.id WHERE q.created_at>=? " +
    "AND (q.frontend!='ui' OR EXISTS(SELECT 1 FROM query_interactions WHERE query_id=q.id AND kind='render')) " +
    "ORDER BY q.created_at DESC,q.rowid DESC LIMIT 512");
  for (const row of rows.iterate(since)) {
    const trace = receiptObject(row.context_json), query = String(row.query).trim();
    if (!trace.replay || trace.continuation || trace.project_ambiguous || query.length > 10000) continue;
    const rating = String(row.rating ?? row.assessment ?? "");
    const positive = rating === "helped" || rating === "useful";
    const live = /实时|当前状态|现在的|最新版本|\b(?:right now|current status|latest version|live status)\b/i.test(query);
    const reason = negative.has(rating) ? rating : row.corrected ? "correction" : live ? "" :
      list(trace.gap_kinds).find(k => gaps.has(k)) ?? (row.no_result ? "miss" : "");
    if (!positive && !reason) continue;
    const topic = subject(query);
    if (!topic.anchors.length) continue;
    const replay = { ...trace.replay as object, filters: receiptObject(row.filters_json), mode: row.mode };
    // Display budgets can differ between clients. Preserve them per attempt
    // without splitting one local question into multiple investigations.
    const { max_chars, limit, ...scope } = replay as Record<string, unknown>;
    const id = sha256(stableJson([row.cwd, scope, topic])).slice(0, 20);
    const group: Group = groups.get(id) ?? { id, ...topic, failures: [] };
    let shown = list(trace.shown_pages);
    if (positive && !row.rating) {
      const adopted = list(JSON.parse(String(row.adopted || "[]")));
      shown = shown.filter(slug => adopted.includes(slug));
    }
    const attempt = { query, generation: String(row.generation_id), at: String(row.created_at), cwd: String(row.cwd), replay, shown, reason };
    if (positive) {
      if (!group.failures.length) group.success ??= attempt;
    } else group.failures.push(attempt);
    groups.set(id, group);
  }
  return [...groups.values()].filter(g => g.failures.length >= 2 || g.failures.some(f => negative.has(f.reason) || f.reason === "correction"))
    .sort((a, b) => Number(b.failures.some(f => f.reason === "misled")) - Number(a.failures.some(f => f.reason === "misled"))
      || b.failures.length - a.failures.length || b.failures[0]!.at.localeCompare(a.failures[0]!.at));
}

/** Reuse a normal investigation. Send no transcript, query, cross-project
 * page, or term that was not already present in the incoming evidence. */
export function learningFocus(store: Store, records: EvidenceRecord[]) {
  const db = store.connect();
  try {
    const texts = records.map(record => record.text.toLowerCase());
    const groups = learningSignals(db, new Date(Date.now() - 30 * 86400000).toISOString());
    const focus = [];
    for (const group of groups) {
      const { anchors, facts, success } = group;
      if (!texts.some(t => anchors.every(a => t.includes(a)) && facts.every(f => facets[f].test(t)))) continue;
      if (success && originalSupport(db, success.shown).some(fact => matchesFact(group, fact.text))) continue;
      focus.push({ anchors, facts });
      if (focus.length === 4) break;
    }
    return focus;
  } finally { store.release(db); }
}

function matchesFact(group: Group, text: string) {
  return group.anchors.every(a => text.toLowerCase().includes(a)) && group.facts.every(f => facets[f].test(text));
}

export interface LearningItem {
  id: string; query: string; occurrences: number; reasons: string[]; last_failed: string;
  status: "waiting" | "pending_replay" | "needs_verification" | "verified" | "unavailable";
  checked: number; variants: number; page?: string; source_id?: string;
}

type Replay = (store: Store, query: string, options: TaskBriefOptions) => SearchResult & { task_context: { gap_summary: Record<string, number> } };
export function replayLearning(store: Store, since: string, search: Replay, budget = 4, offset = 0) {
  return store.readSnapshot(view => {
    const db = view.connect();
    const generation = view.getState("current_generation") ?? "";
    const groups = learningSignals(db, since);
    const start = offset % (groups.length || 1);
    const items = groups.slice(start).concat(groups.slice(0, start)).slice(0, 24).map((group): LearningItem => {
      const first = group.failures[0]!;
      const questions = new Map(group.failures.map(f => [f.query, f.replay]));
      const item: LearningItem = { id: group.id, query: first.query, occurrences: group.failures.length,
        reasons: [...new Set(group.failures.map(f => f.reason))], last_failed: first.at, status: "waiting", checked: 0, variants: questions.size };
      if (!generation || generation === first.generation) return item;
      if (!budget) return { ...item, status: "pending_replay" };
      try {
        const cwd = realpathSync(first.cwd || view.config._workspace_root);
        if (!pathContains(view.config._workspace_root, cwd)) return { ...item, status: "unavailable" };
        for (const [query, replay] of questions) {
          if (!budget) return { ...item, status: "pending_replay" };
          budget--;
          const options = queryOptions({ ...replay, query });
          const result = search(view, query, { ...options, record: false, cwd });
          item.checked++;
          if (Object.keys(result.task_context.gap_summary).some(k => gaps.has(k))) return item;
          const usable = result.pages.filter(p => verifiedForUse(p) && !p.tags.includes("system-navigation")).slice(0, 3);
          const supported = originalSupport(db, usable.map(p => p.slug)).find(fact => matchesFact(group, fact.text));
          if (!supported || item.page && item.page !== supported.slug) return item;
          item.page = supported.slug;
          item.source_id = supported.sources[0]!.source_id;
        }
        item.status = "needs_verification";
        // Retrieval alone cannot prove a fix. Require later direct feedback
        // or verified adoption of this same, still-current published revision.
        if (item.page && group.success?.shown.includes(item.page) && db.prepare(
          "SELECT 1 FROM generation_page_map m JOIN pages p ON p.slug=m.slug AND p.content_hash=m.content_hash WHERE m.generation_id=? AND p.slug=?",
        ).get(group.success.generation, item.page)) item.status = "verified";
      } catch { item.status = "unavailable"; }
      return item;
    });
    return { groups: groups.length, checked: items.reduce((n, i) => n + i.checked, 0),
      verified: items.filter(i => i.status === "verified").length, items };
  });
}
