import type { BusinessWikiConfig, EvidenceRecord } from "./contracts.js";
import { Store } from "./store.js";
import { sha256, stableJson, utcNow } from "./util.js";

export interface EventWindow { record: EvidenceRecord; fingerprint: string; start: number; end: number; total: number }

/** The normal compiler and an explicit replay use identical immutable event windows. */
export function eventWindowAt(config: BusinessWikiConfig, record: EvidenceRecord, start: number): EventWindow {
  if (!Number.isInteger(start) || start < 0 || start > record.text.length ||
    (start > 0 && /[\uDC00-\uDFFF]/.test(record.text[start] ?? "") && /[\uD800-\uDBFF]/.test(record.text[start - 1]!))) {
    throw new Error("event window offset must be an in-range UTF-16 boundary");
  }
  const configured = Number((config.worker as Record<string, unknown> | undefined)?.event_window_chars ?? 50000);
  const budget = Number.isFinite(configured) ? Math.max(2000, Math.min(50000, Math.trunc(configured))) : 50000;
  let end = Math.min(record.text.length, start + budget);
  if (end < record.text.length && /[\uD800-\uDBFF]/.test(record.text[end - 1]!)) end--;
  return { fingerprint: sha256(record.text), start, end, total: record.text.length, record: { ...record,
    text: record.text.slice(start, end), metadata: { ...record.metadata,
      compilation_window: { start_char: start, end_char: end, extracted_chars: record.text.length, extraction_complete: true,
        start_asset: 0, end_asset: 0, extracted_assets: 0, locator: `chars:${start}-${end}` } } } };
}

export function eventCompileBatchLimit(config: BusinessWikiConfig): number {
  const worker = (config.worker ?? {}) as Record<string, unknown>;
  const perRun = Number(worker.max_events_per_run ?? 20);
  const perCompile = Number(worker.max_events_per_compile ?? 4);
  const normalizedRun = Number.isFinite(perRun) ? Math.max(1, Math.floor(perRun)) : 20;
  const normalizedCompile = Number.isFinite(perCompile) ? Math.max(1, Math.floor(perCompile)) : 4;
  return Math.min(normalizedRun, normalizedCompile);
}

export function prepareEventWindow(store: Store, record: EvidenceRecord): EventWindow {
  const fingerprint = sha256(record.text);
  let prior: Record<string, unknown> = {};
  try { prior = JSON.parse(store.getState(`event-coverage:${record.id}`) ?? "{}"); } catch {}
  const reviewed = Number(prior.reviewed_chars ?? 0);
  const start = prior.payload_sha256 === fingerprint && Number.isInteger(reviewed) && reviewed >= 0 && reviewed < record.text.length ? reviewed : 0;
  return eventWindowAt(store.config, record, start);
}

/** Advance only after an actual successful compile/noop, never on a failed prefix. */
export function finishEventWindow(store: Store, window: EventWindow): boolean {
  const complete = window.end >= window.total;
  store.setState(`event-coverage:${window.record.id}`, stableJson({ payload_sha256: window.fingerprint, reviewed_chars: window.end, total_chars: window.total, complete, updated_at: utcNow() }));
  if (complete) store.finishItems("events", [window.record.id]);
  else store.requeueClaimedItems("events", [window.record.id], "remaining complete event windows require review", true);
  return complete;
}
