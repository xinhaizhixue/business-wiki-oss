import { firstIsolation, type Progress } from "./maintenance-progress.js";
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

// Entries arrive in least-recently-attempted order. Give a newly isolated
// page its first due retry promptly. After a promotion the oldest eligible
// entry gets a turn, even across intervening normal batches and restarts.
function nextDeferred(
  queue: Iterable<Deferred>,
  hashes: ReadonlyMap<string, string>,
  promoted: boolean,
  now: number,
) {
  let oldest: Deferred | undefined;
  for (const row of queue) {
    if (row.pageHash === hashes.get(row.slug) && (row.waitingForEvidence || (row.retryAt && !(Date.parse(row.retryAt) <= now)))) continue;
    oldest ??= row;
    if (promoted) break;
    if (firstIsolation(row)) return { pending: row, promote: row !== oldest };
  }
  return { pending: oldest, promote: false };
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
  const { pending, promote } = nextDeferred(outstanding.values(), hashes, sweep.promoted === true, now);
  const count = sweep.tail_turns;
  const tail = typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
  const atEnd = found < 0 && sweep.scan_complete === true && pending !== undefined && tail < maxTailTurns;
  const offset = atEnd ? pages.length : Math.max(0, found);
  const remaining = pages.slice(offset);
  const eligible = outstanding.size ? remaining.filter(page => !outstanding.has(page.slug)) : remaining;
  const deferred = outstanding.size > 0 &&
    (!eligible.length || (pending !== undefined && sweep.segment_turn === true && found >= 0));
  return {
    after, offset, eligible, deferred, pending,
    // A normal turn can itself discover a new long page or fail validation.
    // Neither case spends the oldest queued page's reserved turn.
    ordinaryState: ordinaryTurn(sweep, outstanding.size > 0),
    deferredState: {
      segment_turn: false,
      tail_turns: !eligible.length && pending ? Math.min(maxTailTurns, tail + 1) : 0,
      promoted: pending ? promote : sweep.promoted === true,
    },
  };
}
