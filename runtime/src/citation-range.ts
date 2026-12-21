export type TextRange = { start: number; end: number };
export type CitationRange =
  | { kind: "descriptive" | "invalid" }
  | ({ kind: "positioned"; nested: TextRange[] } & TextRange);

function interval(start: number, end: number) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end;
}

function annotation(suffix: string) {
  // These delimiters were used for chapter names, versions and section notes.
  // A bare second coordinate or an adjacent number is not a section label.
  const match = /^(?:[;,；，：#]\s*(.+)|\((.+)\)|（(.+)）)$/u.exec(suffix);
  const note = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  return /[\p{L}§]/u.test(note) || /^\d+(?:\.\d+)+(?:、\d+(?:\.\d+)+)*$/.test(note);
}

/** Only a leading range or a locator assignment positions a citation.
 * The original reference, including its annotation, is always retained as data. */
export function citationRange(value: string): CitationRange {
  const locator = value.trim();
  const marker = /(?:^|(?:original_)?locator=)chars:/.exec(locator);
  if (!marker) return { kind: "descriptive" };
  if (locator.indexOf("chars:") !== marker.index + marker[0].length - "chars:".length) return { kind: "invalid" };
  const range = /^(\d+)-(\d+)(.*)$/u.exec(locator.slice(marker.index + marker[0].length));
  if (!range) return { kind: "invalid" };
  const start = Number(range[1]),
    end = Number(range[2]);
  if (!interval(start, end)) return { kind: "invalid" };
  let suffix = range[3]!.trim();
  const original = marker[0] === "original_locator=chars:";
  if (original && locator[marker.index - 1] === "(" && suffix.startsWith(")")) suffix = suffix.slice(1).trim();
  if (suffix && !annotation(suffix)) return { kind: "invalid" };
  const nested: TextRange[] = [];
  // A legacy original_locator can carry finer-grained pointers inside its
  // annotation. Validate every one. Never merge two disjoint intervals.
  for (const part of suffix.split("chars:").slice(1)) {
    const inside = /^(\d+)-(\d+)(?=$|[\s;；,，。)）])/u.exec(part);
    if (!original || !inside) return { kind: "invalid" };
    const a = Number(inside[1]),
      b = Number(inside[2]);
    if (!interval(a, b) || a < start || b > end) return { kind: "invalid" };
    nested.push({ start: a, end: b });
  }
  return { kind: "positioned", start, end, nested };
}

export function characterBoundary(value: string, at: number): boolean {
  return (
    Number.isSafeInteger(at) &&
    at >= 0 &&
    at <= value.length &&
    !(at > 0 && /[\ud800-\udbff]/.test(value[at - 1]!) && /[\udc00-\udfff]/.test(value[at] ?? ""))
  );
}

export function validRange(value: string, range: TextRange): boolean {
  return interval(range.start, range.end) && characterBoundary(value, range.start) && characterBoundary(value, range.end);
}

/** Only numeric intervals go into source URLs. Free text and the full
 * locator never need to appear in request logs. */
export function positionToken(range: Extract<CitationRange, { kind: "positioned" }>) {
  return [range, ...range.nested].map((part) => part.start + "-" + part.end).join(",");
}

export function checkedPosition(value: string, token: string): TextRange | null {
  const positions = token.split(",");
  let outer: TextRange | undefined;
  for (const position of positions) {
    const match = /^(\d+)-(\d+)$/.exec(position);
    if (!match) return null;
    const part = { start: Number(match[1]), end: Number(match[2]) };
    if (!validRange(value, part)) return null;
    if (outer && (part.start < outer.start || part.end > outer.end)) return null;
    outer ??= part;
  }
  return outer ?? null;
}
