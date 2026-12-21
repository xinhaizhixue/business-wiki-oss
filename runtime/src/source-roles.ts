import type { EvidenceReference, WikiPage } from "./contracts.js";
import { contextMetadata } from "./context-metadata.js";
import { referenceKey } from "./validation.js";

export type SourceRole = "claim" | "applicability" | "supplementary";

/** Read old records defensively, without editing the stored evidence. */
export function references(items: unknown): EvidenceReference[] {
  if (!Array.isArray(items)) return [];
  return items.filter(item => item && typeof item.source_id === "string" && item.source_id.length > 0 &&
    typeof item.locator === "string" && item.locator.trim().length > 0 &&
    (item.observation_id == null || typeof item.observation_id === "string"));
}

/** Claims can quote a narrower range of the same observation. Applicability
 * needs the very same locator, as in publication validation. */
export function boundReferences(sources: EvidenceReference[], evidence: EvidenceReference[], scope: boolean) {
  if (!evidence.length) return [];
  const key = (ref: EvidenceReference) => scope ? JSON.stringify([referenceKey(ref), ref.locator]) : referenceKey(ref);
  const listed = new Set(sources.map(key));
  return evidence.filter(ref => listed.has(key(ref)));
}

/** Only bind references that pass the same checks used for publication.
 * Keep the original claim text and all readable page sources on display. */
export function pageCitations(page: WikiPage) {
  const sources = references(page.sources);
  const cited = new Set(boundReferences(sources, page.claims.flatMap(claim => references(claim.evidence)), false));
  const app = contextMetadata(page.applicability);
  const scope = boundReferences(sources, references(app?.evidence), true);
  let incomplete = !Array.isArray(page.sources) || sources.length !== page.sources.length ||
    Boolean(page.applicability && (!app || app.evidence.length !== scope.length));
  const claims = page.claims.map(claim => {
    const evidence = Array.isArray(claim.evidence) ? claim.evidence.filter(ref => cited.has(ref)) : [];
    const missing = evidence.length === 0 || evidence.length !== claim.evidence.length;
    if (missing) incomplete = true;
    return { ...claim, evidence, ...(missing ? { incomplete_citations: true } : {}) };
  });
  const applicability = app && { ...app, evidence: scope };
  const usage = sourceRoles({ sources, claims, ...(applicability ? { applicability } : {}) });
  return { usage, sources, claims, applicability, incomplete };
}

/** Classify validated publication references without building a UI
 * presentation for every page during structural checks. */
export function sourceRoles(page: Pick<WikiPage, "sources" | "claims" | "applicability">): Map<string, SourceRole[]> {
  const direct = new Set<string>();
  for (const claim of page.claims) {
    for (const ref of claim.evidence) direct.add(referenceKey(ref));
  }
  const scope = page.applicability?.evidence;
  const conditions = new Set(Array.isArray(scope) ? scope.map(referenceKey) : []);
  const usage = new Map<string, SourceRole[]>();
  for (const source of page.sources) {
    const key = referenceKey(source);
    const roles: SourceRole[] = [];
    if (direct.has(key)) roles.push("claim");
    if (conditions.has(key)) roles.push("applicability");
    if (!roles.length) roles.push("supplementary");
    usage.set(key, roles);
  }
  return usage;
}
