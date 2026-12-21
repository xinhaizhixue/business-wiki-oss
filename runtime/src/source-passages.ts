import type { SourcePassage } from "./contracts.js";
import { sha256 } from "./util.js";

function escaped(value: string): string {
  const slash = String.fromCharCode(92);
  const special = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", slash]);
  return [...value].map(char => special.has(char) ? slash + char : char).join("");
}

/** Keep API/error/resource identifiers ahead of broad synonym expansion. */
export function queryIdentifiers(query: string): string[] {
  return [...new Set([...query.matchAll(/[A-Za-z][A-Za-z0-9_.:/-]{2,100}/g)]
    .map(match => match[0].replace(/[.:/-]+$/, ""))
    .filter(value => /[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]|[_./:-]/.test(value))
    .map(value => value.toLocaleLowerCase()))].slice(0, 8);
}

function startBoundary(text: string, offset: number): number {
  let start = Math.max(0, offset);
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(text[start] ?? "")) start -= 1;
  const line = text.lastIndexOf("\n", start);
  return line >= 0 && start - line < 160 ? line + 1 : start;
}
function endBoundary(text: string, offset: number, minimum: number): number {
  let end = Math.min(text.length, offset);
  if (end === text.length) return end;
  if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? "")) end += 1;
  const line = text.lastIndexOf("\n", end);
  return line > minimum && end - line < 160 ? line : end;
}

/** Deterministic, bounded passage selection. Never rewrites or whitespace-folds evidence. */
export function sourcePassages(sourceId: string, text: string, query: string, tokens: string[], maxChars = 3600): SourcePassage[] {
  if (!text || maxChars < 1) return [];
  const identifiers = new Set(queryIdentifiers(query));
  const scopedIdentifiers = [...query.matchAll(/[A-Za-z][A-Za-z0-9_.:/-]{11,100}/g)]
    .map(match => match[0]).filter(value => [...value.matchAll(/[a-z][A-Z]/g)].length >= 2).map(value => value.toLocaleLowerCase());
  const terms = [...new Set([...identifiers, ...tokens])].filter(token => token.length > 1).slice(0, 48);
  const occurrences = terms.map(term => {
    const positions: number[] = [];
    const pattern = new RegExp(escaped(term), "giu");
    let match: RegExpExecArray | null;
    while (positions.length < 64 && (match = pattern.exec(text))) positions.push(match.index);
    return { term, positions, weight: (identifiers.has(term) ? 12 * term.length : /[\p{Script=Han}]/u.test(term) ? 3 : 1) / Math.sqrt(Math.max(1, positions.length)) };
  }).filter(item => item.positions.length).sort((a, b) => b.weight - a.weight);
  const centers = [...new Set(occurrences.flatMap(item => item.positions.slice(0, 16)))].slice(0, 160);
  if (!centers.length) centers.push(0);
  const width = Math.min(2400, maxChars);
  const windows = centers.map(center => {
    let offset = startBoundary(text, Math.max(0, center - Math.floor(width / 4)));
    let end = endBoundary(text, offset + width, offset);
    let scoped = 0;
    // Keep an API's table with its own heading, rather than the identical
    // Version/Id rows in the preceding endpoint. Leave generic concepts broad.
    const headingStart = text.lastIndexOf("\n#", center);
    const start = headingStart >= 0 ? headingStart + 1 : text.startsWith("#") ? 0 : -1;
    if (start >= 0) {
      const lineEnd = text.indexOf("\n", start);
      const heading = text.slice(start, Math.min(lineEnd < 0 ? text.length : lineEnd, start + 512));
      if (scopedIdentifiers.some(id => heading.toLocaleLowerCase().includes(id))) {
        const level = heading.match(/^#+/)?.[0].length ?? 0;
        let next = lineEnd < 0 ? -1 : text.indexOf("\n#", lineEnd);
        let nested = 0;
        while (next >= 0 && next < offset + width && nested++ < 64 && (text.slice(next + 1, next + 8).match(/^#+/)?.[0].length ?? 0) > level) next = text.indexOf("\n#", next + 2);
        const sectionEnd = next >= 0 ? next + 1 : text.length;
        offset = Math.max(start, offset); end = Math.min(sectionEnd, endBoundary(text, offset + width, offset));
        scoped = 1;
      }
    }
    let score = 0, anchors = 0;
    for (const item of occurrences) {
      const count = item.positions.filter(pos => pos >= offset && pos < end).length;
      if (count) score += item.weight * (1 + Math.min(2, count - 1) * 0.12);
      if (count && identifiers.has(item.term)) anchors += 1;
    }
    return { offset, end, score, anchors, scoped };
  }).sort((a, b) => b.scoped - a.scoped || b.anchors - a.anchors || b.score - a.score || a.offset - b.offset);
  const selected: Array<{ offset: number; end: number; score: number }> = [];
  let remaining = maxChars;
  for (const window of windows) {
    if (selected.length >= 2 || (selected.length > 0 && remaining < 300)) break;
    if (selected.some(item => Math.max(item.offset, window.offset) < Math.min(item.end, window.end))) continue;
    const end = endBoundary(text, Math.min(window.end, window.offset + remaining), window.offset);
    const value = { ...window, end };
    selected.push(value); remaining -= end - window.offset;
  }
  const fingerprint = sha256(text);
  return selected.map(window => ({ id: `passage-${sha256(`${sourceId}:${fingerprint}:${window.offset}:${window.end}`).slice(0, 24)}`,
    source_id: sourceId, offset: window.offset, end_offset: window.end, total_chars: text.length,
    content_fingerprint: fingerprint, text: text.slice(window.offset, window.end), score: Number(window.score.toFixed(6)) }));
}
