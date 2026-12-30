import type { BusinessWikiConfig, ProposalReview } from "./contracts.js";
import { normalizeReview } from "./normalization.js";
import { validateReview, validateWithSchema, ValidationError } from "./validation.js";

type Json = Record<string, unknown>;

export function scopeObjection(review: ProposalReview) {
  if (review.verdict === "dispute" || review.conflicts.length) return "conflict";
  if (review.unsupported_claims.length) return "needs-evidence";
  if (review.verdict !== "accept" || review.required_actions.length) return "review-not-accepted";
  return null;
}

/** All candidate pages share one independent review request. No partial,
 * duplicate or unrelated answer can certify even one page. */
export function scopeReviewer(config: BusinessWikiConfig, slugs: string[]) {
  const group = slugs.length > 1;
  const rejected = new Set<string>();
  const read = (value: Json) => {
    const decisions = new Map<string, ProposalReview>();
    const shared = group && !Object.hasOwn(value, "reviews");
    // Capture objections before validating the envelope. A malformed sibling
    // can require a format repair even when this page's finding is complete.
    if (group) {
      for (const item of [value, ...(Array.isArray(value.reviews) ? value.reviews : [])]) {
        if (!item || typeof item !== "object") continue;
        const veto = ["revise", "dispute", "quarantine"].includes(item.verdict) ||
          [item.unsupported_claims, item.conflicts, item.required_actions].some(list => Array.isArray(list) && list.length);
        if (!veto) continue;
        if (slugs.includes(item.slug)) rejected.add(item.slug);
        else for (const slug of slugs) rejected.add(slug);
      }
    }
    if (!group || shared) {
      // A legacy whole-group objection vetoes every draft. An unscoped
      // approval cannot replace individual findings.
      if (shared) validateWithSchema(config, value, "review.schema.json");
      const review = normalizeReview(value);
      validateReview(config, review);
      if (shared && !scopeObjection(review)) throw new ValidationError(["expected a review for every proposed slug"]);
      for (const slug of slugs) decisions.set(slug, review);
    } else {
      validateWithSchema(config, value, "scope-review.schema.json");
      for (const item of value.reviews as (Json & { slug: string })[]) {
        const review = normalizeReview(item);
        validateReview(config, review);
        if (!slugs.includes(item.slug) || decisions.has(item.slug))
          throw new ValidationError(["scope review contains an unknown or duplicate slug"]);
        decisions.set(item.slug, review);
      }
      if (decisions.size !== slugs.length) throw new ValidationError(["scope review omitted a proposed slug"]);
      for (const [slug, review] of decisions) {
        if (rejected.has(slug) && !scopeObjection(review))
          throw new ValidationError(["correcting a scope review cannot clear a previous objection"]);
      }
    }
    return { decisions, shared };
  };
  return {
    schema: group ? "scope-review.schema.json" : "review.schema.json",
    instructions: group
      ? "Return reviews, one complete independent review per proposed slug " + JSON.stringify(slugs) +
        ". Judge each change as if applied alone. Check interactions and mark every affected page if a shared " +
        "conflict exists. Accept only independently supported changes with no outstanding action. " +
        "Do not attribute a finding to an unrelated page. Keep reasons brief and specific.\n"
      : "",
    read,
  };
}
