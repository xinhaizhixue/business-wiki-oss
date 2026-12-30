import { firstIsolation, readyForReview, type Progress } from "./maintenance-progress.js";
import type { Store } from "./store.js";

type Deferred = Omit<Progress, "data">;
type Cursor = Record<string, unknown>;

// Give a short run of consecutive reviews a chance to finish a long page.
// A continuously ready queue cannot monopolize the end of the rotation.
const maxTailTurns = 4;

export function readAuditCursor(store: Store, kind: "semantic" | "deep"): Cursor {
  const value = store.getState("health_sweep_" + kind);
  try {
    const parsed: unknown = JSON.parse(value ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Cursor;
  } catch {
    // Old or malformed cursors can restart without clearing the review queue.
  }
  return {};
}

export function ordinaryTurn(sweep: Cursor, hasBacklog: boolean) {
  return { segment_turn: hasBacklog, tail_turns: 0, promoted: hasBacklog && sweep.promoted === true };
}

// A page still awaiting a valid packet competes with the ordinary scan,
// not just with other incomplete pages. Reserve every turn after a promotion
// for the oldest eligible page, including across restarts.
function nextDeferred(
  queue: Iterable<Deferred>,
  hashes: ReadonlyMap<string, string>,
  promoted: boolean,
  unfinishedScan: boolean,
  now: number,
) {
  let oldest: Deferred | undefined;
  let priority: Deferred | undefined;
  let continuation: Deferred | undefined;
  let active = 0;
  for (const row of queue) {
    if (row.pageHash === hashes.get(row.slug) && !readyForReview(row, now)) continue;
    oldest ??= row;
    // A timed-out provider can return before the first valid receipt.
    // Give that page the same bounded turn as a failed packet or final check.
    if (firstIsolation(row) || row.priorityReview || (row.retryAt && row.reason === "review-unavailable"))
      priority ??= row;
    // A held slice can have unread neighbors. Let those pages use extra
    // turns only while the ordinary scan is itself leaving work unfinished.
    if ((unfinishedScan && row.unseenSegments) || row.reason === "invalid-audit-output" ||
        row.reason === "in-progress" || row.reason === "segment-planned" ||
        row.reason === "run-budget") {
      continuation ??= row;
      active++;
    }
  }
  const pending = promoted ? oldest : priority ?? continuation ?? oldest;
  return { pending, promote: pending !== oldest, busy: active > 1 };
}

export function auditTurn(
  sweep: Cursor,
  pages: readonly { slug: string }[],
  hashes: ReadonlyMap<string, string>,
  outstanding: ReadonlyMap<string, Deferred>,
  now = Date.now(),
) {
  const after = typeof sweep.after_slug === "string" ? sweep.after_slug : "";
  const found = after ? pages.findIndex(page => page.slug.localeCompare(after) > 0) : 0;
  const { pending, promote, busy } = nextDeferred(
    outstanding.values(), hashes, sweep.promoted === true, !after || outstanding.has(after), now,
  );
  const count = sweep.tail_turns;
  const tail = typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
  const atEnd = found < 0 && sweep.scan_complete === true && pending !== undefined && tail < maxTailTurns;
  const offset = atEnd ? pages.length : Math.max(0, found);
  const remaining = pages.slice(offset);
  const eligible = outstanding.size ? remaining.filter(page => !outstanding.has(page.slug)) : remaining;
  const deferred = outstanding.size > 0 &&
    (!eligible.length || (pending !== undefined && sweep.segment_turn === true && found >= 0));
  // Spend existing turns on several ready continuations before opening
  // another page. Keep at least one ordinary turn in every four.
  const burst = busy && tail + 1 < 3;
  return {
    after, offset, eligible, deferred, pending,
    // A normal turn can itself discover a new long page or fail validation.
    // Neither case spends the oldest queued page's reserved turn.
    ordinaryState: ordinaryTurn(sweep, outstanding.size > 0),
    deferredState: {
      segment_turn: burst,
      tail_turns: pending && (!eligible.length || burst) ? Math.min(maxTailTurns, tail + 1) : 0,
      promoted: pending ? promote : sweep.promoted === true,
    },
  };
}
