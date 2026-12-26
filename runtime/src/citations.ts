import { buildSearchContext } from "./intelligence.js";
import { queryOptions } from "./query-contract.js";
import { Store } from "./store.js";
import { sha256 } from "./util.js";

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("citation verification requires an object");
  return value as ObjectValue;
}

/** Checks quotations and retrieval boundaries, not semantic entailment. */
export function verifySourceQuotes(store: Store, raw: unknown): ObjectValue {
  const request = object(raw), query = String(request.query ?? "").trim();
  if (!query || query.length > 4000 || !Array.isArray(request.citations) || request.citations.length < 1 || request.citations.length > 100) throw new Error("query and 1..100 citations are required");
  const filters = request.filters === undefined ? {} : object(request.filters);
  for (const [key, value] of Object.entries(filters)) if (!["workspace", "project", "environment", "version", "since", "until", "status", "scope"].includes(key) || typeof value !== "string") throw new Error("invalid citation filters");
  const limit = Number(request.limit ?? 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw new Error("invalid citation retrieval limit");
  const options = queryOptions({ query, filters, limit, subjects: request.subjects, actions: request.actions, mode: request.mode });
  const result = buildSearchContext(store, query, { ...options, record: false,
    cwd: typeof request.cwd === "string" ? request.cwd : store.config._workspace_root });
  if (request.generation_id !== undefined && request.generation_id !== result.current_generation) throw new Error("citation context generation changed; retrieve again");
  const ids = [...new Set([...result.sources.map(source => source.source_id), ...result.pages.flatMap(page => page.sources.map(ref => String(ref.source_id)))])];
  const allowed = new Set(ids);
  const checked = new Map<number, ObjectValue>();
  const groups = new Map<string, Array<{ index: number; citation: ObjectValue; quote: string | undefined }>>();
  request.citations.forEach((rawCitation, index) => {
    const citation = object(rawCitation), id = String(citation.source_id ?? "");
    const quote = citation.quote === undefined ? undefined : String(citation.quote);
    const passageId = citation.passage_id;
    const range = citation.end_offset !== undefined;
    if (!id || (quote !== undefined && (!quote || quote.length > 4000))) throw new Error("each citation needs source_id and a nonempty quote of at most 4000 characters, a passage_id, or a fingerprint-bound range");
    if (passageId !== undefined && (typeof passageId !== "string" || !/^passage-[0-9a-f]{24}$/.test(passageId) || quote !== undefined || citation.offset !== undefined || range)) throw new Error("choose one citation selector: quote, passage_id, or an exact range");
    if (range && (!Number.isInteger(citation.offset) || !Number.isInteger(citation.end_offset) || Number(citation.offset) < 0 || Number(citation.end_offset) <= Number(citation.offset) || Number(citation.end_offset) - Number(citation.offset) > 4000 || typeof citation.content_fingerprint !== "string")) throw new Error("citation ranges require UTF-16 offset/end_offset, at most 4000 characters, and content_fingerprint");
    if (quote === undefined && passageId === undefined && !range) throw new Error("citation selector is required");
    if (!allowed.has(id)) { checked.set(index, { source_id: id, valid: false, reason: "source_not_in_retrieved_scope" }); return; }
    const values = groups.get(id) ?? []; values.push({ index, citation, quote }); groups.set(id, values);
  });
  // Do not load every page/source body just to verify a handful of quotations.
  for (const [id, group] of groups) {
    const record = store.evidenceRecords([id])[0];
    const source = record?.text;
    if (source === undefined) { group.forEach(item => checked.set(item.index, { source_id: id, valid: false, reason: "source_missing" })); continue; }
    const fingerprint = sha256(source);
    for (const { index, citation, quote: suppliedQuote } of group) {
      if (citation.content_fingerprint !== undefined && citation.content_fingerprint !== fingerprint) { checked.set(index, { source_id: id, valid: false, reason: "source_fingerprint_changed" }); continue; }
      const selectedPassage = citation.passage_id === undefined ? undefined : result.sources.find(item => item.source_id === id)?.excerpts?.find(item => item.id === citation.passage_id);
      if (citation.passage_id !== undefined && !selectedPassage) { checked.set(index, { source_id: id, valid: false, reason: "passage_not_in_current_retrieval" }); continue; }
      if (selectedPassage && selectedPassage.content_fingerprint !== fingerprint) { checked.set(index, { source_id: id, valid: false, reason: "source_fingerprint_changed" }); continue; }
      const rangeStart = selectedPassage?.offset ?? Number(citation.offset);
      const rangeEnd = selectedPassage?.end_offset ?? Number(citation.end_offset);
      const derived = selectedPassage !== undefined || citation.end_offset !== undefined;
      const splitsCharacter = (position: number): boolean => position > 0 && position < source.length && /[\uD800-\uDBFF]/u.test(source[position - 1] ?? "") && /[\uDC00-\uDFFF]/u.test(source[position] ?? "");
      if (derived && (rangeEnd > source.length || rangeEnd - rangeStart > 4000 || splitsCharacter(rangeStart) || splitsCharacter(rangeEnd))) {
        checked.set(index, { source_id: id, valid: false, reason: "invalid_original_range" }); continue;
      }
      const quote = derived ? source.slice(rangeStart, rangeEnd) : suppliedQuote!;
      if (derived && suppliedQuote !== undefined && suppliedQuote !== quote) { checked.set(index, { source_id: id, valid: false, reason: "quote_does_not_match_range" }); continue; }
      const matchedPassage = result.sources.find(item => item.source_id === id)?.excerpts?.find(item => item.text.includes(quote));
      const offset = derived ? rangeStart : citation.offset === undefined
        ? matchedPassage ? matchedPassage.offset + matchedPassage.text.indexOf(quote) : source.indexOf(quote)
        : Number(citation.offset);
      if (!Number.isInteger(offset) || offset < 0 || splitsCharacter(offset) || splitsCharacter(offset + quote.length) || source.slice(offset, offset + quote.length) !== quote) {
        checked.set(index, { source_id: id, valid: false, reason: "not_a_contiguous_original_quote",
          whitespace_only_difference: source.replace(/\s+/g, " ").includes(quote.replace(/\s+/g, " ")) }); continue;
      }
      let contextStart = Math.max(0, offset - 600), contextEnd = Math.min(source.length, offset + quote.length + 600);
      if (contextStart && /[\uDC00-\uDFFF]/u.test(source[contextStart] ?? "")) contextStart -= 1;
      if (/[\uD800-\uDBFF]/u.test(source[contextEnd - 1] ?? "")) contextEnd += 1;
      checked.set(index, { source_id: id, source_title: record!.title, valid: true, offset, end_offset: offset + quote.length, content_fingerprint: fingerprint, quote,
        surrounding_context: { offset: contextStart, end_offset: contextEnd, text: source.slice(contextStart, contextEnd) },
        locator_resolution: selectedPassage ? "selected_passage" : derived ? "explicit_range" : citation.offset !== undefined ? "explicit_offset" : matchedPassage ? "retrieved_passage" : "full_source_match" });
    }
  }
  if (store.getState("current_generation") !== result.current_generation) throw new Error("citation context generation changed; retrieve again");
  const verified = request.citations.map((_, index) => checked.get(index)!);
  return { generation_id: result.current_generation, passed: verified.every(item => item.valid),
    semantic_support: "not_assessed", citations: verified,
    note: "A matching quotation does not prove meaning. Review surrounding_context and preserve the original subject, conditions and timeframe. Headings or partial windows cannot establish full-document absence." };
}
