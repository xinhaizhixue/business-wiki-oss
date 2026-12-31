import type { BusinessWikiConfig, ProposalReview } from "./contracts.js";
import { hasReviewFinding, normalizeReview, reviewReader } from "./normalization.js";
import { reviewObjection, validateReview, validateWithSchema, ValidationError } from "./validation.js";

type Json = Record<string, unknown>;

/** One independent review request with complete, unambiguous coverage.
 * Slugs identify candidate pages or groups in a single event packet. */
export function reviewBySlug(config: BusinessWikiConfig, slugs: string[]) {
  const group = slugs.length > 1;
  const single = reviewReader(config, group);
  const rejected = new Set<string>();
  const read = (value: Json) => {
    const decisions = new Map<string, ProposalReview>();
    const shared = group && !Object.hasOwn(value, "reviews");
    // Capture objections before validating the envelope. A malformed sibling
    // can require a format repair even when this finding is complete.
    if (group) {
      for (const item of [value, ...(Array.isArray(value.reviews) ? value.reviews : [])]) {
        if (!item || typeof item !== "object") continue;
        if (!hasReviewFinding(item)) continue;
        if (slugs.includes(item.slug)) rejected.add(item.slug);
        else for (const slug of slugs) rejected.add(slug);
      }
    }
    if (!group || shared) {
      // A legacy whole-group objection vetoes every draft. An unscoped
      // approval cannot replace individual findings.
      const review = single(value);
      if (shared && !reviewObjection(review)) throw new ValidationError(["expected a review for every proposed slug"]);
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
        if (rejected.has(slug) && !reviewObjection(review))
          throw new ValidationError(["correcting a scope review cannot clear a previous objection"]);
      }
    }
    return { decisions, shared };
  };
  return {
    schema: group ? "scope-review.schema.json" : "review.schema.json", read,
  };
}

export function scopeReviewer(config: BusinessWikiConfig, slugs: string[]) {
  return {
    ...reviewBySlug(config, slugs),
    instructions: slugs.length > 1
      ? "Return reviews, one complete independent review per proposed slug " + JSON.stringify(slugs) +
        ". Judge each change as if applied alone. Check interactions and mark every affected page if a shared " +
        "conflict exists. Accept only independently supported changes with no outstanding action. " +
        "Do not attribute a finding to an unrelated page. Keep reasons brief and specific.\n"
      : "",
  };
}
