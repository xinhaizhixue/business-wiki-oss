import type { EvidenceRecord, EvidenceReference } from "./contracts.js";
import { stableJson } from "./util.js";
import { characterBoundary, citationRange, validRange } from "./citation-range.js";

/** A legacy field name or description is not an offset. Retain the stored
 * evidence, even when the named field follows a long prefix. Never interpret
 * locators as instructions, file names to open, or paths into other sessions. */
export function citationWindow(record: EvidenceRecord, ref: EvidenceReference) {
  if (record.id !== ref.source_id) return null;
  const range = citationRange(ref.locator);
  if (range.kind === "invalid") return null;
  const start = range.kind === "positioned" ? range.start : 0;
  const end = range.kind === "positioned" ? range.end : record.text.length;
  if (!validRange(record.text, { start, end })) return null;
  if (range.kind === "positioned" && range.nested.some((part) => !validRange(record.text, part))) return null;
  const observation = ref.observation_id
    ? record.observations?.find((item) => item.id === ref.observation_id)
    : undefined;
  if (ref.observation_id && !observation) return null;
  return {
    ref,
    title: record.title,
    kind: record.kind,
    start,
    end,
    length: record.text.length,
    partial: start > 0 || end < record.text.length,
    text: record.text.slice(start, end),
    ...(observation ? { observation } : {}),
  };
}

type Window = NonNullable<ReturnType<typeof citationWindow>>;
export interface CitedPassage {
  source: EvidenceRecord;
  window: Window;
  refs: EvidenceReference[];
}

/** Only share bytes from the exact same immutable record, observation and
 * interval. Original locators and their claim bindings stay distinct. */
export function citedPassages(
  records: readonly EvidenceRecord[],
  refs: readonly EvidenceReference[],
): CitedPassage[] | null {
  const byId = new Map(records.map((record) => [record.id, record]));
  const groups = new Map<string, CitedPassage>();
  for (const ref of refs) {
    const source = byId.get(ref.source_id);
    if (!source) return null;
    const window = citationWindow(source, ref);
    if (!window) return null;
    const key = stableJson([source.id, ref.observation_id ?? null, window.start, window.end]);
    const prior = groups.get(key);
    if (prior) prior.refs.push(ref);
    else {
      if (!window.text.trim()) return null;
      groups.set(key, { source, window, refs: [ref] });
    }
  }
  return [...groups.values()];
}

/** Draft only. A shortened draft must go through the full review protocol. */
export function passageExcerpt(text: string, limit: number): string {
  const end = Math.min(text.length, limit);
  return text.slice(0, characterBoundary(text, end) ? end : end - 1);
}
