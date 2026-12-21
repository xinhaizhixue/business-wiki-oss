import type { GoldCase } from "./evaluation.js";
import { Store } from "./store.js";
import { sha256, stableJson } from "./util.js";

type ObjectValue = Record<string, unknown>;
export interface RetrievedCase { id: string; slugs: string[]; source_ids?: string[] }
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("answer evaluation expects an object");
  return value as ObjectValue;
}
function rate(numerator: number, denominator: number): number | null {
  return denominator ? Number((numerator / denominator).toFixed(6)) : null;
}

function context(store: Store, detail: RetrievedCase): { source_ids: string[]; fingerprint: string; texts: Map<string, string> } {
  const pages = detail.slugs.map(slug => store.wikiPage(slug)).filter(page => page !== null);
  const ids = [...new Set([...(detail.source_ids ?? []),
    ...pages.flatMap(page => [...page.sources, ...page.claims.flatMap(claim => claim.evidence)].map(ref => ref.source_id))])].sort();
  const records = store.evidenceRecords(ids);
  const texts = new Map(records.map(record => [record.id, record.text]));
  return { source_ids: ids, texts, fingerprint: sha256(stableJson({
    pages: pages.map(page => [page.slug, page.content_hash]), sources: records.map(record => ({
      id: record.id, text_sha256: sha256(record.text), title: record.title, original_uri: record.original_uri,
      content_hash: record.content_hash, media_type: record.media_type, created_at: record.created_at,
      metadata: record.metadata, origins: record.origins ?? [], observations: record.observations ?? [],
    })),
  })) };
}

export function buildAnswerTemplate(store: Store, cases: GoldCase[], details: RetrievedCase[], fingerprint: string): ObjectValue {
  return { version: 1, suite_fingerprint: fingerprint, generation_id: store.getState("current_generation"),
    instructions: "Run the calling Agent on these queries. A separate human or external judge must review the exact response and its complete delivered context, including source origins and repository observations for version claims. Fill review only after checking every factual claim against original evidence. Labels are review input, not model self-certification.",
    cases: cases.map(item => {
      const detail = details.find(value => value.id === item.id)!;
      const evidence = context(store, detail);
      return { case_id: item.id, query: item.query, retrieved_slugs: detail.slugs,
        retrieved_source_ids: detail.source_ids ?? [],
        context_fingerprint: evidence.fingerprint, source_ids: evidence.source_ids,
        response: "", abstained: false, review: null };
    }) };
}

/** Scores independently reviewed run records; never treats a resolvable source as semantic proof. */
export function evaluateAnswers(store: Store, cases: GoldCase[], details: RetrievedCase[], fingerprint: string, raw?: unknown): ObjectValue {
  const missing = { status: "not_assessed", method: "independently_reviewed_annotations", total_cases: cases.length,
    reviewed_cases: 0, review_coverage: 0, faithfulness: null, citation_accuracy: null, citation_resolvability: null,
    correctness: null, abstention_accuracy: null, abstention_precision: null, abstention_recall: null,
    note: "Supply generation-bound calling-Agent responses and separate complete reviews using --answers; source existence is not a semantic assessment." };
  if (raw === undefined) return missing;
  const payload = object(raw);
  if (payload.version !== 1 || !Array.isArray(payload.cases) || payload.cases.length > 500 ||
      payload.suite_fingerprint !== fingerprint || payload.generation_id !== store.getState("current_generation")) {
    throw new Error("answer assessment does not match the current suite/generation");
  }
  let reviewed = 0, correct = 0, claims = 0, supported = 0, citations = 0, resolved = 0, accurateCitations = 0;
  let abstentionCorrect = 0, trueAbstentions = 0, falseAbstentions = 0, missedAbstentions = 0;
  const seen = new Set<string>();
  const results: ObjectValue[] = [];
  for (const rawRecord of payload.cases) {
    const record = object(rawRecord);
    const id = String(record.case_id ?? "");
    const item = cases.find(value => value.id === id);
    const detail = details.find(value => value.id === id);
    if (!item || !detail || seen.has(id)) throw new Error("unknown or duplicate answer case");
    seen.add(id);
    const evidence = context(store, detail);
    if (record.query !== item.query || stableJson(record.retrieved_slugs) !== stableJson(detail.slugs) ||
        stableJson(record.retrieved_source_ids ?? []) !== stableJson(detail.source_ids ?? []) || record.context_fingerprint !== evidence.fingerprint) {
      throw new Error(`answer context changed for ${id}; rerun and review its current response`);
    }
    if (record.review == null) { results.push({ id, status: "unreviewed" }); continue; }
    const review = object(record.review);
    const response = String(record.response ?? "");
    if (response.length > 100_000 || typeof record.abstained !== "boolean" || typeof review.correct !== "boolean" ||
        review.complete !== true || !["human", "external-judge"].includes(String(review.method)) ||
        !String(review.reviewer ?? "").trim() || !String(review.rubric_version ?? "").trim() ||
        review.response_sha256 !== sha256(response) || !Array.isArray(review.claims) || review.claims.length > 100) {
      throw new Error(`answer ${id} needs a complete independent review bound to its exact response`);
    }
    if (!record.abstained && response.trim() && review.claims.length === 0) throw new Error(`answer ${id} has no reviewed factual claims`);
    reviewed += 1; correct += Number(review.correct);
    abstentionCorrect += Number(record.abstained === !item.answerable);
    trueAbstentions += Number(record.abstained && !item.answerable);
    falseAbstentions += Number(record.abstained && item.answerable);
    missedAbstentions += Number(!record.abstained && !item.answerable);
    let caseClaims = 0, caseSupported = 0, caseCitations = 0, caseResolved = 0;
    for (const rawClaim of review.claims) {
      const claim = object(rawClaim);
      const text = String(claim.text ?? "");
      const verdict = String(claim.verdict ?? "");
      if (!text || !response.includes(text) || !["supported", "contradicted", "insufficient"].includes(verdict) ||
          !Array.isArray(claim.citations) || claim.citations.length > 30) throw new Error(`invalid reviewed claim in ${id}`);
      claims += 1; caseClaims += 1;
      let valid = 0;
      for (const rawCitation of claim.citations) {
        const citation = object(rawCitation);
        const source = evidence.texts.get(String(citation.source_id ?? ""));
        const quote = String(citation.quote ?? "");
        const exact = Boolean(source && quote && quote.length <= 4000 && source.includes(quote));
        citations += 1; caseCitations += 1; resolved += Number(exact); caseResolved += Number(exact);
        valid += Number(exact); accurateCitations += Number(exact && verdict === "supported");
      }
      const grounded = verdict === "supported" && valid > 0;
      supported += Number(grounded); caseSupported += Number(grounded);
    }
    results.push({ id, status: "reviewed", method: review.method, reviewer: review.reviewer, rubric_version: review.rubric_version,
      response_sha256: review.response_sha256, correct: review.correct, abstained: record.abstained,
      claims: caseClaims, supported_claims: caseSupported, citations: caseCitations, resolvable_citations: caseResolved });
  }
  return { ...missing, status: reviewed === cases.length ? "assessed" : "partial", reviewed_cases: reviewed,
    review_coverage: rate(reviewed, cases.length) ?? 0,
    faithfulness: rate(supported, claims), citation_accuracy: rate(accurateCitations, citations),
    citation_resolvability: rate(resolved, citations), correctness: rate(correct, reviewed),
    abstention_accuracy: rate(abstentionCorrect, reviewed),
    abstention_precision: rate(trueAbstentions, trueAbstentions + falseAbstentions),
    abstention_recall: rate(trueAbstentions, trueAbstentions + missedAbstentions),
    denominators: { reviewed_cases: reviewed, factual_claims: claims, citations,
      abstained_cases: trueAbstentions + falseAbstentions, unanswerable_cases: trueAbstentions + missedAbstentions },
    details: results, note: "Semantic metrics depend on supplied independent reviews; exact quote/source checks are deterministic. Calibrate external judges with human reviews." };
}
