import { citationRange, validRange } from "./citation-range.js";
import type { PageRecord, EvidenceComparison } from "./contracts.js";
import { contextMetadata } from "./context-metadata.js";
import { revisedClaims } from "./corrections.js";
import { verifiedForUse } from "./page-evidence.js";
import { stableJson, sha256 } from "./util.js";
import type { DatabaseSync } from "node:sqlite";

export interface OriginalSupport {
  source_id: string;
  locator: string;
  origins: string[];
  textHash: string;
  hash: string;
}

/** A match is an extract, not a model's opinion about entailment. Paraphrases,
 * imported summaries, events and inaccessible records can still be read via
 * normal citations, but are never counted as independent original cases. */
export function originalSupport(db: DatabaseSync, slugs: string[]) {
  const facts = new Map<string, { slug: string; text: string; sources: OriginalSupport[] }>();
  if (!slugs.length) return [];
  const revised = revisedClaims(db, slugs);
  const rows = db.prepare("SELECT c.id,c.page_slug,c.text,c.evidence_json FROM claims c " +
    "WHERE c.page_slug IN (SELECT value FROM json_each(?)) AND c.superseded_at IS NULL " +
    "AND c.status='verified' AND length(trim(c.text)) BETWEEN 6 AND 1200 ORDER BY c.rowid DESC LIMIT 64");
  const origins = db.prepare("SELECT original_uri FROM source_origins WHERE source_id=?");
  const observed = db.prepare("SELECT 1 FROM source_observations WHERE id=? AND source_id=?");
  const lookup = db.prepare("SELECT content_hash,original_uri,extracted_text FROM sources " +
    "WHERE id=? AND instr(extracted_text,?)>0 AND status='done' AND kind NOT IN ('summary','federation','wiki','generated') " +
    "AND original_uri NOT LIKE 'federation:%' AND original_uri NOT LIKE 'wiki:%' " +
    "AND json_valid(metadata_json) AND json_extract(metadata_json,'$.derived_from') IS NULL");
  // One review may cite a long attachment dozens of times. Reuse only the
  // most recent original, never carrying text across queries or snapshots.
  let last: { id: string; body: string; textHash: string; hash: string; origins: string[] } | undefined;
  for (const row of rows.iterate(JSON.stringify(slugs))) {
    if (revised.has(String(row.id))) continue;
    let evidence: unknown;
    try { evidence = JSON.parse(String(row.evidence_json)); } catch { continue; }
    if (!Array.isArray(evidence)) continue;
    const text = String(row.text).trim();
    const sources: OriginalSupport[] = [];
    for (const ref of evidence.slice(0, 8)) {
      if (!ref?.source_id || !ref.locator) continue;
      const id = String(ref.source_id);
      if (ref.observation_id && !observed.get(String(ref.observation_id), id)) continue;
      if (last?.id !== id) {
        const item = lookup.get(id, text);
        if (!item) continue;
        const body = String(item.extracted_text);
        last = { id, body, textHash: sha256(body.trim()), hash: String(item.content_hash),
          origins: [String(item.original_uri), ...origins.all(id).map(o => String(o.original_uri))] };
      } else if (!last.body.includes(text)) continue;
      const { body, origins: locations, hash, textHash } = last;
      const range = citationRange(String(ref.locator));
      if (range.kind === "invalid" || (range.kind === "positioned" &&
        (!validRange(body, range) || range.nested.some(part => !validRange(body, part)) ||
        !body.slice(range.start, range.end).includes(text)))) continue;
      sources.push({ source_id: id, locator: String(ref.locator), origins: locations, textHash, hash });
    }
    if (sources.length) facts.set(String(row.id), { slug: String(row.page_slug), text, sources });
  }
  return [...facts.values()];
}

/** Only use already selected, in-scope hits. A link does not establish
 * causality. Never expand the search into another workspace or a hidden hit. */
export function compareEvidence(db: DatabaseSync, selected: PageRecord[]): EvidenceComparison {
  const pages = new Map(selected.filter(p => !p.tags.includes("system-navigation") &&
    !["other_scope", "ambiguous"].includes(p.review?.kind ?? "")).slice(0, 8).map(p => [p.slug, p]));
  const relations: EvidenceComparison["relations"] = [];
  const slugs = [...pages.keys()];
  const metadata = new Map([...pages].map(([slug, page]) => [slug, contextMetadata(page.applicability)]));
  for (const [from, app] of metadata) for (const kind of ["requires", "conflicts", "supersedes"] as const) {
    for (const to of app?.[kind] ?? []) {
      if (pages.has(to) && from !== to) relations.push({ from, to, kind });
    }
  }
  for (const edge of db.prepare("SELECT from_slug,to_slug FROM edges WHERE from_slug IN (SELECT value FROM json_each(?)) " +
    "AND to_slug IN (SELECT value FROM json_each(?)) ORDER BY from_slug,to_slug LIMIT 12").iterate(JSON.stringify(slugs), JSON.stringify(slugs))) {
    const from = String(edge.from_slug), to = String(edge.to_slug);
    if (from !== to && !relations.some(e => e.from === from && e.to === to)) relations.push({ from, to, kind: "link" });
  }
  const caution = new Set(relations.flatMap(edge => edge.kind === "conflicts" ? [edge.from, edge.to] : edge.kind === "supersedes" ? [edge.to] : []));
  const grouped = new Map<string, { observation: EvidenceComparison["observations"][number]; seen: Set<string> }>();
  for (const fact of originalSupport(db, slugs)) {
    const page = pages.get(fact.slug)!;
    const app = metadata.get(page.slug);
    const state = verifiedForUse(page) && !caution.has(fact.slug) ? "supported" : "check";
    const key = stableJson([state, fact.text, page.memory_scope, page.validity_scope, app ?
      [app.subjects.map(s => s.id), app.actions.map(a => a.id), app.conditions, app.environments, app.excluded_subjects, app.excluded_actions] : page.slug]);
    if (!grouped.has(key)) grouped.set(key, { seen: new Set(), observation: {
      text: fact.text, validity_scope: page.validity_scope, conditions: app?.conditions ?? [], state, cases: [],
    } });
    const { observation, seen } = grouped.get(key)!;
    for (const ref of fact.sources) {
      const ids = [ref.hash, ref.textHash, ...ref.origins.filter(Boolean)];
      const duplicate = ids.some(id => seen.has(id));
      for (const id of ids) seen.add(id);
      if (!duplicate && observation.cases.length < 4) {
        observation.cases.push({ slug: page.slug, source_id: ref.source_id, locator: ref.locator });
      }
    }
  }
  const observations = [...grouped.values()].map(g => g.observation)
    .sort((a, b) => b.cases.length - a.cases.length).slice(0, 6);
  const prerequisites = relations.filter(r => r.kind === "requires").map(r => r.to);
  const check_first = [...new Set([...prerequisites.filter(slug => !relations.some(r => r.from === slug && r.kind === "requires")), ...caution])];
  return { observations, relations: relations.slice(0, 16), check_first, causality: "not_inferred" };
}
