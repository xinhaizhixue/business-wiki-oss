import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { AgentRunner, providers } from "./agent.js";
import { eventWindowAt } from "./event-coverage.js";
import { ExclusiveLease } from "./lease.js";
import { Pipeline } from "./pipeline.js";
import { Store } from "./store.js";
import { atomicWrite, redactText, sha256, stableJson, utcNow } from "./util.js";

type ObjectValue = Record<string, unknown>;
export interface EventReplayOptions { run?: boolean; maxWindows?: number; offset?: number; expectedSha256?: string; runner?: AgentRunner }

function originalState(store: Store, id: string): string {
  const db = store.connect();
  try { return stableJson({ event: db.prepare("SELECT * FROM events WHERE id=?").get(id) ?? null,
    coverage: store.getState(`event-coverage:${id}`) }); }
  finally { db.close(); }
}

function attemptsFor(store: Store, operationId: string, started: string): ObjectValue[] {
  const directory = join(store.config._brain_home, "logs");
  if (!existsSync(directory)) return [];
  const after = started.replaceAll(/[:.+-]/g, "");
  return readdirSync(directory).filter(name => /^\d{8}T\d{9}Z-.*\.json$/.test(name) && name >= after).sort().flatMap(name => {
    try {
      const r = JSON.parse(readFileSync(join(directory, name), "utf8")) as ObjectValue;
      if ((r.trace as ObjectValue | undefined)?.operation_id !== operationId) return [];
      return [{ run_id: r.run_id, provider: r.provider, role: r.role, model: r.model, output_schema: r.output_schema,
        process_status: r.process_status, validation_status: r.validation_status, error_category: r.validation_error_category,
        cache_hit: r.cache_hit, trace: r.trace }];
    } catch { return []; }
  });
}

/** An explicit owner operation against the original record in the current library. */
export async function replayOriginalEvent(store: Store, eventId: string, options: EventReplayOptions = {}): Promise<ObjectValue> {
  const maximum = options.maxWindows ?? 8;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 32) throw new Error("replay max-windows must be 1..32");
  const record = store.evidenceRecords([eventId]).find(item => item.evidence_type === "event" && item.id === eventId);
  if (!record) throw new Error(`original event not found: ${eventId}`);
  const fingerprint = sha256(record.text);
  if (options.expectedSha256 && options.expectedSha256 !== fingerprint) throw new Error("original event changed since replay planning");
  const windows: ObjectValue[] = [];
  let cursor = offset;
  do {
    const window = eventWindowAt(store.config, record, cursor);
    windows.push({ start_char: window.start, end_char: window.end, total_chars: window.total });
    cursor = window.end;
  } while (cursor < record.text.length && windows.length < maximum);
  const runner = options.runner ?? new AgentRunner(store.config);
  const provider = String((runner.config.agent as ObjectValue | undefined)?.provider ?? "auto");
  // A single replay can override the workspace preference. Capture the
  // runner's first choice before any window starts.
  const primary = providers(runner.config)[0];
  const plan = { event_id: record.id, evidence_type: record.evidence_type, event_type: record.kind,
    input_sha256: fingerprint, total_chars: record.text.length, offset, planned_windows: windows,
    planned_complete: cursor >= record.text.length, workspace_root: store.config._workspace_root,
    library: store.config._brain_home, provider, fallback_allowed: provider === "auto", fresh_model_calls: true,
    uses_existing_wiki_context: true, original_queue_and_coverage_preserved: true };
  if (!options.run) return { mode: "original-event-replay", plan, executed: false };
  if (store.readOnly) throw new Error("event replay requires the local writable library owner");
  return new ExclusiveLease(join(store.config._brain_home, "state", "worker.lock"), "Business Wiki Worker").run(async () => {
    const before = originalState(store, eventId);
    const operationId = `replay-${randomUUID()}`;
    const started = utcNow();
    const directory = join(store.config._brain_home, "state", "replays");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${operationId}.json`);
    const receipt: ObjectValue = { mode: "original-event-replay", operation_id: operationId, plan, started_at: started,
      executed: true, status: "running", complete: false, reviewed_chars: offset, windows: [], receipt_path: path };
    const save = (): void => atomicWrite(path, `${JSON.stringify(receipt, null, 2)}\n`, 0o600);
    save();
    const pipeline = new Pipeline(store.config, store, runner);
    const completed: ObjectValue[] = [];
    try {
      for (const window of windows) {
        const result = await pipeline.replayEventWindow(eventId, Number(window.start_char), operationId, fingerprint);
        completed.push(result); receipt.windows = completed;
        if (result.decision === "quarantine") { receipt.status = "quarantined"; break; }
        receipt.reviewed_chars = result.end_char; save();
      }
      receipt.complete = Number(receipt.reviewed_chars) >= record.text.length && completed.length === windows.length && receipt.status !== "quarantined";
      if (receipt.status !== "quarantined") receipt.status = receipt.complete ? "complete" : "partial";
    } catch (error) {
      receipt.status = "failed";
      receipt.error = redactText(error instanceof Error ? error.message : String(error)).slice(0, 6000);
    } finally {
      receipt.finished_at = utcNow();
      receipt.original_state_unchanged = originalState(store, eventId) === before;
      receipt.attempts = attemptsFor(store, operationId, started);
      const attempts = receipt.attempts as ObjectValue[];
      receipt.fallback_used = attempts.some(item => item.provider !== primary);
      const tracedEveryWindow = completed.every(window => ["investigator", "extractor"].every(role => attempts.some(item =>
        item.role === role && item.validation_status === "passed" &&
        (item.trace as ObjectValue).window_start === window.start_char)));
      receipt.full_record_complete = Boolean(receipt.complete && offset === 0);
      receipt.traex_complete = Boolean(receipt.full_record_complete && tracedEveryWindow && attempts.length > 0 && attempts.every(item => item.provider === "traex" && item.cache_hit === false));
      if (!receipt.original_state_unchanged) { receipt.complete = false; receipt.full_record_complete = false; receipt.traex_complete = false; receipt.status = "failed"; receipt.error = "original event queue or coverage state changed during replay"; }
      receipt.next_offset = receipt.complete ? null : receipt.reviewed_chars;
      save();
    }
    return receipt;
  });
}
