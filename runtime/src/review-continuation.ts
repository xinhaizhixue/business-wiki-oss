import { characterBoundary } from "./citation-range.js";
import type { CitedPassage } from "./review-citations.js";
import type { EvidenceReference } from "./contracts.js";
import { redactText } from "./util.js";

export type Excerpt = { start: number; end: number; text: string };
export interface CitationCheck {
  bindings: { ref: EvidenceReference; claim_indices: number[] }[];
  excerpts: Excerpt[];
}

/** A claim may cite several records that cannot fit in one packet. Share
 * literal passages only for the claim indices being checked in this group.
 * A page-level reference cannot supply support for an unrelated claim. */
export function otherCitations(local: Set<CitationCheck>, all: CitationCheck[]): CitationCheck[] {
  if (!local.size || all.length < 2) return [];
  const claims = new Set([...local].flatMap(check => check.bindings.flatMap(b => b.claim_indices)));
  const result: CitationCheck[] = [];
  for (const check of all) {
    if (local.has(check)) continue;
    const bindings = check.bindings.map(({ ref, claim_indices }) => ({
      ref, claim_indices: claim_indices.filter(index => claims.has(index)),
    })).filter(item => item.claim_indices.length);
    if (bindings.length) result.push({ bindings, excerpts: check.excerpts });
  }
  return result;
}

/** Original offsets within the same citation and capture. A recheck or
 * final comparison may read these in addition to the required material. */
export function crossSection(passage: CitedPassage, claims: readonly { text: string }[]): Excerpt[] {
  const { text, start } = passage.window;
  const ranges: Excerpt[] = [];
  function add(a: number, b: number) {
    a = Math.max(0, a);
    b = Math.min(text.length, b);
    if (!characterBoundary(text, a)) a++;
    if (!characterBoundary(text, b)) b--;
    if (a >= b || ranges.some((r) => r.start <= start + a && start + b <= r.end)) return;
    ranges.push({ start: start + a, end: start + b, text: text.slice(a, b) });
  }
  add(0, 320);
  add(text.length - 640, text.length);
  // A field may sit in the middle of a stored event. Treat its name as a
  // literal within the authorized text. Never follow a locator as a path.
  const names = passage.refs.flatMap((ref) =>
    [...ref.locator.matchAll(/(?:^|\bsection=)([A-Za-z_]\w{2,79})(?=$|[;，；\s])/gu)].map(
      (match) => JSON.stringify(match[1]),
    ),
  );
  for (const needle of [...new Set(names), ...claims.map((c) => c.text)]) {
    if (ranges.length >= 4) break;
    const at = text.indexOf(needle);
    if (at >= 0) add(at - 96, at + 416);
  }
  const merged: Excerpt[] = [];
  for (const next of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (!last || last.end < next.start) merged.push(next);
    else if (last.end < next.end) {
      last.text += next.text.slice(last.end - next.start);
      last.end = next.end;
    }
  }
  return merged;
}

export interface Receipt {
  segment: string;
  checked: string[];
  verdict: "clear" | "needs_evidence";
  summary: string;
}

export interface CheckpointParts {
  passed: Receipt[];
  held: Receipt[];
}

/** Keep a sparse set of verified receipts. A later success cannot cover a
 * hole, and a held receipt cannot appear in the final review as a success. */
export class ReviewProgress {
  private readonly checked = new Map<number, Receipt>();

  constructor(private readonly parts: CheckpointParts) {}

  restore(old: Partial<CheckpointParts>, locate: (r: Receipt) => number | undefined) {
    const seen = new Set<number>();
    for (const [key, verdict] of [
      ["passed", "clear"],
      ["held", "needs_evidence"],
    ] as const) {
      if (!Array.isArray(old[key])) continue;
      for (const item of old[key]!) {
        if (item?.verdict !== verdict) continue;
        const i = locate(item);
        if (i === undefined) continue;
        if (seen.has(i)) this.checked.delete(i);
        else this.checked.set(i, item);
        seen.add(i);
      }
    }
    this.sync();
  }

  clear() {
    this.checked.clear();
    this.sync();
  }

  save(i: number, item: Receipt) {
    // Map.set alone retains the previous position. Move each validated
    // recheck to the tail so a persistent gap cannot monopolize retries.
    this.checked.delete(i);
    this.checked.set(i, { ...item, summary: redactText(item.summary) });
    this.sync();
  }

  private sync() {
    // The final skeptic reads page order. The existing held array stores
    // retry order across restarts, including checkpoints from older builds.
    this.parts.passed = [...this.checked]
      .filter(([, item]) => item.verdict === "clear")
      .sort(([a], [b]) => a - b)
      .map(([, item]) => item);
    this.parts.held = [...this.checked.values()].filter((item) => item.verdict === "needs_evidence");
  }

  /** Unseen packets first, then held packets with additional source text.
   * An identical unresolved packet may only run on a later scheduled retry. */
  next(
    plan: readonly { linked?: { segment: string; legacySegment?: string | undefined } | undefined }[],
    retry: boolean,
  ) {
    const unseen = plan.findIndex((_, i) => !this.checked.has(i));
    if (unseen >= 0) return unseen;
    const linked = plan.findIndex((p, i) => {
      const r = this.checked.get(i);
      return (
        p.linked &&
        r?.verdict === "needs_evidence" &&
        p.linked.segment !== r.segment &&
        p.linked.legacySegment !== r.segment
      );
    });
    if (linked >= 0) return linked;
    if (retry) {
      for (const [i, item] of this.checked) {
        if (item.verdict === "needs_evidence") return i;
      }
    }
    return -1;
  }

  held(i: number) {
    return this.checked.get(i)?.verdict === "needs_evidence";
  }
}
